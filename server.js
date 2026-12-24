// LiveAvatar session minter for the Rich Gang AI Collective Council.
//
// What it does: mints HeyGen LiveAvatar FULL session tokens and starts the
// LiveKit session server-side, then hands the browser ONLY the LiveKit
// credentials it needs to join the room. The LiveAvatar session_token NEVER
// leaves this server; it is kept in-memory keyed by session_id for
// keep-alive / stop.
//
// How the API key is supplied (in order):
//   1. Environment variable LIVEAVATAR_API_KEY (the deploy-time path:
//      set it in the host's env / Vercel env vars. Never write it to a file.)
//   2. Local dev only: a fresh dynamic-credential surrogate fetched per
//      upstream call from the local authd unix socket
//      (/run/hatch/auth/authd.sock, credential "custom.liveavatar").
//      The surrogate (hsurr:...) is sent as the X-API-KEY header value and
//      the runtime swaps it for the real key on egress to the registered
//      host api.liveavatar.com. A long-running server CAN use this pattern
//      locally because a fresh surrogate is fetched for every call —
//      verified live 2026-12-12 — but it does NOT exist on a deployed host,
//      so deployment must use (1).
//
// Security rules baked in:
//   - Redirects are disabled on every authenticated upstream request
//     (fetch redirect: "manual"; a 3xx is treated as failure).
//   - No key, surrogate, session_token or LiveKit token is ever logged.
//     Logs carry only method, path, status and session_id.
//   - The session_token is never included in any response.
//
// Speak is NOT a REST endpoint here, by design: in FULL mode the avatar
// speaks via LiveKit data-channel events on topic "agent-control"
// (avatar.speak_text / avatar.speak_response / avatar.interrupt) sent by
// the browser client after it joins the room with livekit_client_token.
// The v3 spec's /api/avatar-speak and /api/speak server routes do not exist
// in LiveAvatar and are intentionally not faked.
//
// Verified live 2026-12-12 (see README.md): sandbox mint/start/keep-alive/
// stop, real EMMA mint + one 6s real start/stop, credits 10.0 -> 10.0.
// Stop auth: X-API-KEY works. Stop `reason` must be one of the enum values
// below — free text is rejected with HTTP 422.

import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

const PORT = (() => { const n = Number(process.env.PORT || 3000);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 3000; })();
// Optional fail-closed bearer for POST routes: set MINTER_BEARER_TOKEN on the
// deploy host and clients must send Authorization: Bearer <token>. Unset =
// legacy open mode (CORS + session-ownership checks still apply).
// Trim: a trailing newline from an env file must not make the token
// unmatchable. (Whitespace-only therefore means "unset" = open mode.)
const MINTER_BEARER = (process.env.MINTER_BEARER_TOKEN || "").trim();
const LIVEAVATAR_BASE = "https://api.liveavatar.com";
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const AUTHD_SOCKET = process.env.JARVIS_AUTHD_SOCK || "/run/hatch/auth/authd.sock";
const AVATAR_CACHE_TTL_MS = 10 * 60 * 1000;

const seats = JSON.parse(readFileSync(new URL("./seats.json", import.meta.url), "utf-8"));
function validateSeatConfig(cfg) {
  if (!cfg?.sandbox?.avatar_id || !cfg?.context?.id || typeof cfg.seats !== "object" || cfg.seats === null) {
    throw new Error("seats.json malformed: sandbox.avatar_id, context.id and seats{} are required");
  }
  // Fail fast at boot on a half-configured seat instead of minting with
  // undefined avatar/voice ids (provider 4xx at best, wrong avatar at worst).
  for (const [name, seat] of [["sandbox", cfg.sandbox], ...Object.entries(cfg.seats)]) {
    if (typeof seat?.avatar_id !== "string" || !seat.avatar_id ||
        typeof seat?.voice_id !== "string" || !seat.voice_id) {
      throw new Error(`seats.json malformed: seat ${name} needs string avatar_id and voice_id`);
    }
    const dur = seat.max_session_duration;
    if (dur !== undefined && (!Number.isInteger(dur) || dur <= 0 || dur > 3600)) {
      throw new Error(`seats.json malformed: seat ${name} max_session_duration must be an integer in 1..3600`);
    }
  }
}
validateSeatConfig(seats);

const CORS_ORIGINS = new Set(
  (process.env.CORS_ORIGINS ||
    "https://rich-gang-ai.vercel.app,http://localhost:3000,http://localhost:5173,http://127.0.0.1:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

// Ownership registry: session_id -> { seat, avatarId, sandbox, createdAt }.
// The session_token is deliberately NOT stored (stop/keep-alive use
// X-API-KEY); the registry exists so keep-alive/stop only act on sessions
// this server minted — no stopping arbitrary session_ids.
const sessions = new Map();
// Hard caps so a mint flood (open mode, or one leaked bearer) cannot burn
// provider credits or grow the registry without bound. 64 active sessions
// is far above the 13-seat Council; 16 concurrent launches likewise.
const MAX_ACTIVE_SESSIONS = 64;
const MAX_CONCURRENT_LAUNCHES = 16;
let launchesInFlight = 0;
function sessionTtlMs(seatCfg) {
  // Registry must outlive the session itself: a seat configured longer
  // than the old fixed 10 minutes would lose keep-alive/stop mid-session.
  const durS = Number.isInteger(seatCfg?.max_session_duration) ? seatCfg.max_session_duration : 0;
  return Math.max(10 * 60 * 1000, (durS + 120) * 1000);
}
function pruneSessions(nowMs = Date.now()) {
  for (const [id, s] of sessions) {
    const expiresAt = s.expiresAt ?? s.createdAt + 10 * 60 * 1000;
    if (nowMs > expiresAt) sessions.delete(id);
  }
}
setInterval(pruneSessions, 60 * 1000).unref();

// Fixed-window global rate limiter. Global (not per-IP) on purpose: behind
// a proxy the client IP is unreliable/spoofable via X-Forwarded-For, and
// what needs protecting here is the provider account, not fairness.
function createRateLimiter({ windowMs, max }) {
  let windowStart = 0;
  let count = 0;
  return (nowMs = Date.now()) => {
    if (nowMs - windowStart >= windowMs) { windowStart = nowMs; count = 0; }
    count += 1;
    return count > max;
  };
}
const launchRateLimited = createRateLimiter({ windowMs: 60_000, max: 60 });
const postRateLimited = createRateLimiter({ windowMs: 60_000, max: 300 });
const getRateLimited = createRateLimiter({ windowMs: 60_000, max: 240 });

const STOP_REASONS = new Set([
  "UNKNOWN",
  "USER_DISCONNECTED",
  "SERVER_ERROR",
  "IDLE_TIMEOUT",
  "NO_CREDITS",
  "USER_CLOSED",
  "AVATAR_DELETED",
  "MAX_DURATION_REACHED",
  "ZOMBIE_SESSION_REAP",
  "AGENT_HANG_UP",
  "DISPATCH_FAILED",
]);

// ---------------------------------------------------------------------------
// API key supply
// ---------------------------------------------------------------------------

// Fetch one fresh surrogate from authd over its unix socket. The surrogate
// is short-lived by design; fetch a new one for every upstream call.
function fetchSurrogate() {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ name: "custom.liveavatar" });
    const req = httpRequest({
      socketPath: AUTHD_SOCKET,
      path: "/v1/credentials/surrogate",
      method: "POST",
      headers: {
        Host: "authd.local",
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        Connection: "close",
      },
    });
    req.setTimeout(5000, () => req.destroy(new Error("authd timeout")));
    req.on("error", reject);
    req.on("response", (res) => {
      const chunks = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", (c) => {
        size += c.length;
        if (size > 64 * 1024) { req.destroy(); reject(new Error("authd response too large")); return; }
        chunks.push(c);
      });
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) {
            return reject(new Error(`authd HTTP ${res.statusCode}`));
          }
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
          const entry = (payload.credentials || []).find((c) => c?.name === "access_token");
          if (!entry || typeof entry.surrogate !== "string" || !entry.surrogate.startsWith("hsurr:")) {
            return reject(new Error("authd returned no usable surrogate"));
          }
          resolve(entry.surrogate);
        } catch (e) {
          reject(e);
        }
      });
    });
    req.end(body);
  });
}

async function getApiKey() {
  if (process.env.LIVEAVATAR_API_KEY) return process.env.LIVEAVATAR_API_KEY;
  return fetchSurrogate();
}

function keySource() {
  return process.env.LIVEAVATAR_API_KEY ? "env" : "surrogate";
}

// ---------------------------------------------------------------------------
// LiveAvatar client (no secrets in errors or logs)
// ---------------------------------------------------------------------------

async function readBoundedText(res, maxBytes) {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("liveavatar response too large");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

async function liveavatar(path, { method = "GET", body = null, bearer = null } = {}) {
  const headers = { "User-Agent": UA };
  if (body !== null) headers["Content-Type"] = "application/json";
  if (bearer) {
    headers["Authorization"] = `Bearer ${bearer}`;
  } else {
    headers["X-API-KEY"] = await getApiKey();
  }
  const res = await fetch(`${LIVEAVATAR_BASE}${path}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`liveavatar refused redirect (HTTP ${res.status})`);
  }
  // Bounded read: a compromised/buggy upstream must not OOM this process
  // with an endless body. 2 MiB is far above any real response here
  // (largest: a 100-avatar page).
  const text = await readBoundedText(res, 2 * 1024 * 1024);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`liveavatar non-JSON response (HTTP ${res.status})`);
  }
  return { status: res.status, data };
}

// ---------------------------------------------------------------------------
// Avatar list cache
// ---------------------------------------------------------------------------

let avatarCache = { at: 0, list: [] };
let avatarInflight = null;

async function listAvatars() {
  if (Date.now() - avatarCache.at < AVATAR_CACHE_TTL_MS && avatarCache.list.length) {
    return avatarCache.list;
  }
  if (avatarInflight) return avatarInflight;
  avatarInflight = fetchAvatars()
    .catch((e) => {
      // Serve the stale list rather than 500ing the picker when the
      // provider hiccups after a previously good fetch.
      if (avatarCache.list.length) return avatarCache.list;
      throw e;
    })
    .finally(() => { avatarInflight = null; });
  return avatarInflight;
}

async function fetchAvatars() {
  const out = [];
  let page = 1;
  for (;;) {
    const { data } = await liveavatar(`/v1/avatars/public?page=${page}&page_size=100`);
    if (data.code !== 1000) throw new Error(`avatars list failed: ${data.message || data.code}`);
    if (!Array.isArray(data.data?.results)) throw new Error("avatars list failed: results not an array");
    out.push(...data.data.results);
    if (!data.data?.next || page >= 10) break;
    page += 1;
  }
  avatarCache = { at: Date.now(), list: out };
  return out;
}

function publicAvatar(a) {
  return {
    id: a.id,
    name: a.name,
    preview_url: a.preview_url,
    default_voice: a.default_voice ? { id: a.default_voice.id, name: a.default_voice.name } : null,
  };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function sendJson(res, status, obj) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(obj);
  try {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(body);
  } catch { /* client vanished mid-response; nothing useful left to do */ }
}

// Provider error text goes back to the client only after redaction: a
// provider that echoes request headers must not bounce our key/surrogate
// to the browser, and length is capped so it cannot be a payload channel.
function safeDetail(value) {
  let s = String(value ?? "").replace(/[^\x20-\x7e]/g, "?");
  const key = process.env.LIVEAVATAR_API_KEY;
  if (key) s = s.split(key).join("<redacted>");
  s = s.replace(/hsurr:[A-Za-z0-9._-]+/g, "<redacted>");
  return s.slice(0, 200);
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers["content-type"] || "");
    // Exact media type: "application/jsonx" or "application/json-evil"
    // must not pass a prefix check. Parameters (; charset=...) are fine.
    if (ct && ct.split(";")[0].trim().toLowerCase() !== "application/json") {
      req.destroy();
      return reject(Object.assign(new Error("content-type must be application/json"), { status: 415 }));
    }
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => { req.destroy(); reject(Object.assign(new Error("body timeout"), { status: 408 })); }, 10_000);
    req.on("data", (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        clearTimeout(timer);
        req.destroy();
        return reject(Object.assign(new Error("body too large"), { status: 413 }));
      }
      chunks.push(c);
    });
    req.on("end", () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf-8");
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(Object.assign(new Error("JSON object expected"), { status: 400 }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("request body aborted"), { status: 400 }));
    });
  });
}

function bearerOk(req) {
  if (!MINTER_BEARER) return true; // legacy open mode, see MINTER_BEARER_TOKEN note
  const h = String(req.headers.authorization || "");
  const provided = /^bearer /i.test(h) ? h.slice(7) : "";
  const a = Buffer.from(provided), b = Buffer.from(MINTER_BEARER);
  return a.length === b.length && timingSafeEqual(a, b);
}

const cleanLog = (v) => String(v).replace(/[^\x20-\x7e]/g, "?").slice(0, 120);

function log(req, status, extra = "") {
  // Never log headers, bodies, keys, surrogates or tokens.
  console.log(`${new Date().toISOString()} ${req.method} ${cleanLog(String(req.url).split("?")[0])} -> ${status}${cleanLog(extra)}`);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

let healthCache = { at: 0, body: null };
let healthInflight = null;

// After a successful start, the id the client receives is the start
// response's session_id — which may differ from the mint id. The registry
// must be keyed by the id the client will present to keep-alive/stop, or
// those calls 404 while the session burns credits. Returns the final id,
// or null when the start payload lacks usable LiveKit credentials (caller
// then stops the session upstream instead of returning a broken 200).
function registerStartedSession(mintId, startData, meta) {
  const d = startData || {};
  if (typeof d.livekit_url !== "string" || !d.livekit_url ||
      typeof d.livekit_client_token !== "string" || !d.livekit_client_token) {
    return null;
  }
  const finalId = typeof d.session_id === "string" && d.session_id ? d.session_id : mintId;
  if (finalId !== mintId) sessions.delete(mintId);
  sessions.set(finalId, meta);
  return finalId;
}

function validSessionId(v) {
  return typeof v === "string" && v.length > 0 && v.length <= 128;
}

const server = http.createServer(async (req, res) => {
  applyCors(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  try {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "POST" && !bearerOk(req)) {
      log(req, 401);
      return sendJson(res, 401, { error: "unauthorized" });
    }
    const limited = req.method === "POST"
      ? (url.pathname === "/api/launch-form" ? launchRateLimited() : postRateLimited())
      : getRateLimited();
    if (limited) {
      log(req, 429);
      res.setHeader("Retry-After", "60");
      return sendJson(res, 429, { error: "rate limited" });
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      if (healthCache.body && Date.now() - healthCache.at < 30_000) return sendJson(res, 200, healthCache.body);
      // Dedupe concurrent probes: one upstream call per cache window,
      // not one per simultaneous health-checker.
      healthInflight ??= (async () => {
        try {
          const { data } = await liveavatar("/v1/avatars/public?page=1&page_size=1");
          const ok = data.code === 1000;
          healthCache = { at: Date.now(), body: { ok, liveavatar: ok ? "reachable" : "down", key_source: keySource() } };
        } catch (e) {
          log(req, 200, ` (liveavatar down: ${e.message})`);
          healthCache = { at: Date.now(), body: { ok: true, liveavatar: "down", key_source: keySource() } };
        } finally {
          healthInflight = null;
        }
        return healthCache.body;
      })();
      log(req, 200);
      return sendJson(res, 200, await healthInflight);
    }

    if (req.method === "GET" && url.pathname === "/api/avatars") {
      const all = await listAvatars();
      const active = all.filter((a) => a.status === "ACTIVE").map(publicAvatar);
      log(req, 200, ` (${active.length} active)`);
      return sendJson(res, 200, { count: active.length, avatars: active });
    }

    if (req.method === "POST" && url.pathname === "/api/launch-form") {
      const body = await readBody(req);
      if (body.seat !== undefined && (typeof body.seat !== "string" || body.seat.length > 64)) {
        return sendJson(res, 400, { error: "seat must be a short string" });
      }
      const seatKey = String(body.seat || "").trim().toUpperCase();
      const sandbox = body.sandbox === true || seatKey === "WAYNE";
      let seatCfg;
      let seatName;
      if (sandbox) {
        seatCfg = seats.sandbox;
        seatName = "WAYNE";
      } else {
        seatCfg = Object.hasOwn(seats.seats, seatKey) ? seats.seats[seatKey] : undefined;
        seatName = seatKey;
        if (!seatCfg) {
          log(req, 404, ` (unmapped seat ${seatKey})`);
          return sendJson(res, 404, {
            error: `seat '${safeDetail(seatKey)}' is not mapped to an avatar`,
            mapped_seats: Object.keys(seats.seats),
          });
        }
      }
      pruneSessions();
      if (sessions.size >= MAX_ACTIVE_SESSIONS || launchesInFlight >= MAX_CONCURRENT_LAUNCHES) {
        log(req, 429, ` (session cap: ${sessions.size} active, ${launchesInFlight} launching)`);
        res.setHeader("Retry-After", "60");
        return sendJson(res, 429, { error: "too many active sessions" });
      }
      launchesInFlight += 1;
      try {
      // Mint a FULL session token (X-API-KEY). FULL requires exactly one of
      // avatar_persona or voice_agent; we pass avatar_persona with the
      // Council context so the avatar can actually talk.
      const mint = await liveavatar("/v1/sessions/token", {
        method: "POST",
        body: {
          mode: "FULL",
          avatar_id: seatCfg.avatar_id,
          avatar_persona: {
            voice_id: seatCfg.voice_id,
            context_id: seats.context.id,
            language: "en",
          },
          is_sandbox: sandbox,
          max_session_duration: seatCfg.max_session_duration,
        },
      });
      if (mint.data.code !== 1000) {
        log(req, 502, ` (mint failed: ${mint.data.message || mint.data.code})`);
        return sendJson(res, 502, { error: "liveavatar mint failed", detail: safeDetail(mint.data.message || mint.data.code) });
      }
      const sessionId = mint.data.data?.session_id;
      const sessionToken = mint.data.data?.session_token;
      if (!sessionId || !sessionToken) {
        log(req, 502, " (mint returned no session)");
        return sendJson(res, 502, { error: "liveavatar mint failed", detail: "no session in response" });
      }
      const meta = { seat: seatName, avatarId: seatCfg.avatar_id, sandbox, createdAt: Date.now(), expiresAt: Date.now() + sessionTtlMs(seatCfg) };
      sessions.set(sessionId, meta);
      // Start with the session token (Bearer). Returns the LiveKit creds.
      let start;
      try {
        start = await liveavatar("/v1/sessions/start", { method: "POST", bearer: sessionToken });
      } catch (e) {
        sessions.delete(sessionId);
        // Best-effort upstream stop so a minted-but-unstarted session cannot burn credits.
        await liveavatar("/v1/sessions/stop", { method: "POST", body: { session_id: sessionId, reason: "SERVER_ERROR" } }).catch(() => {});
        throw e;
      }
      if (start.data.code !== 1000) {
        sessions.delete(sessionId);
        await liveavatar("/v1/sessions/stop", { method: "POST", body: { session_id: sessionId, reason: "SERVER_ERROR" } }).catch(() => {});
        log(req, 502, ` (start failed: ${start.data.message || start.data.code})`);
        return sendJson(res, 502, { error: "liveavatar start failed", detail: safeDetail(start.data.message || start.data.code) });
      }
      const d = start.data.data || {};
      const finalId = registerStartedSession(sessionId, d, meta);
      if (finalId === null) {
        sessions.delete(sessionId);
        await liveavatar("/v1/sessions/stop", { method: "POST", body: { session_id: sessionId, reason: "SERVER_ERROR" } }).catch(() => {});
        log(req, 502, " (start returned no LiveKit credentials)");
        return sendJson(res, 502, { error: "liveavatar start failed", detail: "no LiveKit credentials in response" });
      }
      log(req, 200, ` (seat ${seatName} session ${finalId} sandbox=${sandbox})`);
      // NOTE: session_token is deliberately NOT in this response.
      return sendJson(res, 200, {
        session_id: finalId,
        livekit_url: d.livekit_url,
        livekit_client_token: d.livekit_client_token,
        max_session_duration: d.max_session_duration,
        ws_url: d.ws_url ?? null,
        avatar: { id: seatCfg.avatar_id, name: seatCfg.avatar_name },
        seat: seatName,
        sandbox,
      });
      } finally {
        launchesInFlight -= 1;
      }
    }

    if (req.method === "POST" && url.pathname === "/api/keep-alive") {
      const body = await readBody(req);
      const sessionId = body.session_id;
      if (!validSessionId(sessionId)) return sendJson(res, 400, { error: "session_id required (short string)" });
      pruneSessions();
      if (!sessions.has(sessionId)) return sendJson(res, 404, { error: "unknown session" });
      const ka = await liveavatar("/v1/sessions/keep-alive", {
        method: "POST",
        body: { session_id: sessionId },
      });
      log(req, ka.data.code === 1000 ? 200 : 502, ` (keep-alive ${sessionId})`);
      return sendJson(res, ka.data.code === 1000 ? 200 : 502, {
        ok: ka.data.code === 1000,
        detail: ka.data.message ? safeDetail(ka.data.message) : undefined,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/session-stop") {
      const body = await readBody(req);
      const sessionId = body.session_id;
      if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 64)) {
        return sendJson(res, 400, { error: "invalid reason", valid_reasons: [...STOP_REASONS] });
      }
      const reason = String(body.reason || "USER_CLOSED").toUpperCase();
      if (!validSessionId(sessionId)) return sendJson(res, 400, { error: "session_id required (short string)" });
      if (!sessions.has(sessionId)) return sendJson(res, 404, { error: "unknown session" });
      if (!STOP_REASONS.has(reason)) {
        return sendJson(res, 400, { error: `invalid reason '${safeDetail(reason)}'`, valid_reasons: [...STOP_REASONS] });
      }
      // Stop auth verified live 2026-12-12: X-API-KEY works.
      const stop = await liveavatar("/v1/sessions/stop", {
        method: "POST",
        body: { session_id: sessionId, reason },
      });
      if (stop.data.code === 1000) sessions.delete(sessionId);
      log(req, stop.data.code === 1000 ? 200 : 502, ` (stop ${sessionId} reason=${reason})`);
      return sendJson(res, stop.data.code === 1000 ? 200 : 502, {
        ok: stop.data.code === 1000,
        detail: stop.data.message ? safeDetail(stop.data.message) : undefined,
      });
    }

    log(req, 404);
    return sendJson(res, 404, { error: "not found" });
  } catch (e) {
    const status = Number.isInteger(e.status) ? e.status : 500;
    log(req, status, ` (${e.message})`);
    return sendJson(res, status, { error: status === 500 ? "internal error" : e.message });
  }
});

// Slow-loris / socket-exhaustion guards. requestTimeout must exceed the
// worst legitimate launch (30s upstream mint + 30s start + stop cleanup).
server.headersTimeout = 10_000;
server.requestTimeout = 90_000;
server.keepAliveTimeout = 5_000;
server.maxRequestsPerSocket = 100;
server.on("clientError", (err, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  else socket.destroy();
});

// Graceful shutdown: stop accepting, best-effort stop every session this
// process minted (so a deploy/restart cannot leave avatars burning
// credits), then force-close lingering keep-alive sockets. Bounded: the
// upstream stops race a deadline and sockets are destroyed after it, so
// SIGTERM can never hang forever on an idle keep-alive connection.
async function gracefulShutdown({ stopSession, deadlineMs = 8_000 } = {}) {
  const stop = stopSession || ((id) =>
    liveavatar("/v1/sessions/stop", { method: "POST", body: { session_id: id, reason: "SERVER_ERROR" } }));
  const ids = [...sessions.keys()];
  sessions.clear();
  const closed = new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
  server.closeIdleConnections?.();
  await Promise.race([
    Promise.allSettled(ids.map((id) => stop(id))),
    new Promise((r) => setTimeout(r, deadlineMs).unref?.()),
  ]);
  server.closeAllConnections?.();
  await Promise.race([closed, new Promise((r) => setTimeout(r, 2_000).unref?.())]);
  return { stopped: ids.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (MINTER_BEARER && MINTER_BEARER.length < 16) {
    console.warn("WARNING: MINTER_BEARER_TOKEN is set but shorter than 16 chars — use a long random token.");
  }
  if (!MINTER_BEARER) {
    console.warn("WARNING: MINTER_BEARER_TOKEN unset — POST routes are open to anyone who can reach this server (rate/session caps still apply). Set it on the deploy host.");
  }
  server.listen(PORT, () => {
    console.log(`liveavatar-minter listening on :${PORT} (key source: ${keySource()})`);
  });
  let shuttingDown = false;
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`${sig} received; stopping minted sessions and shutting down`);
      await gracefulShutdown().catch(() => {});
      process.exit(0);
    });
  }
}

export {
  server, readBody, bearerOk, cleanLog, sessions,
  createRateLimiter, pruneSessions, safeDetail, registerStartedSession,
  validateSeatConfig, gracefulShutdown, MAX_ACTIVE_SESSIONS,
};
