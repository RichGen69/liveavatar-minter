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
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

const PORT = Number(process.env.PORT || 3000);
const LIVEAVATAR_BASE = "https://api.liveavatar.com";
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const AUTHD_SOCKET = process.env.JARVIS_AUTHD_SOCK || "/run/hatch/auth/authd.sock";
const AVATAR_CACHE_TTL_MS = 10 * 60 * 1000;

const seats = JSON.parse(readFileSync(new URL("./seats.json", import.meta.url), "utf-8"));

const CORS_ORIGINS = new Set(
  (process.env.CORS_ORIGINS ||
    "https://rich-gang-ai.vercel.app,http://localhost:3000,http://localhost:5173,http://127.0.0.1:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

// In-memory session store: session_id -> { sessionToken, seat, avatarId, sandbox, createdAt }.
// The sessionToken is held ONLY so the server can act on the session later
// (e.g. a Bearer-auth stop fallback). It is never returned to any client.
const sessions = new Map();
function pruneSessions() {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.createdAt > 10 * 60 * 1000) sessions.delete(id);
  }
}
setInterval(pruneSessions, 60 * 1000).unref();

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
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
          if (res.statusCode !== 200) {
            return reject(new Error(`authd HTTP ${res.statusCode}`));
          }
          const entry = (payload.credentials || []).find((c) => c.name === "access_token");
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
  const text = await res.text();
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

async function listAvatars() {
  if (Date.now() - avatarCache.at < AVATAR_CACHE_TTL_MS && avatarCache.list.length) {
    return avatarCache.list;
  }
  const out = [];
  let page = 1;
  for (;;) {
    const { data } = await liveavatar(`/v1/avatars/public?page=${page}&page_size=100`);
    if (data.code !== 1000) throw new Error(`avatars list failed: ${data.message || data.code}`);
    out.push(...(data.data.results || []));
    if (!data.data.next || page >= 10) break;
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
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => {
      chunks.push(c);
      if (Buffer.concat(chunks).length > 64 * 1024) reject(new Error("body too large"));
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function log(req, status, extra = "") {
  // Never log headers, bodies, keys, surrogates or tokens.
  console.log(`${new Date().toISOString()} ${req.method} ${req.url} -> ${status}${extra}`);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  applyCors(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  try {
    const url = new URL(req.url, "http://localhost");

    if (req.method === "GET" && url.pathname === "/api/health") {
      try {
        const { data } = await liveavatar("/v1/avatars/public?page=1&page_size=1");
        const ok = data.code === 1000;
        log(req, 200);
        return sendJson(res, 200, { ok, liveavatar: ok ? "reachable" : "down", key_source: keySource() });
      } catch (e) {
        log(req, 200, ` (liveavatar down: ${e.message})`);
        return sendJson(res, 200, { ok: true, liveavatar: "down", key_source: keySource() });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/avatars") {
      const all = await listAvatars();
      const active = all.filter((a) => a.status === "ACTIVE").map(publicAvatar);
      log(req, 200, ` (${active.length} active)`);
      return sendJson(res, 200, { count: active.length, avatars: active });
    }

    if (req.method === "POST" && url.pathname === "/api/launch-form") {
      const body = await readBody(req);
      const seatKey = String(body.seat || "").trim().toUpperCase();
      const sandbox = body.sandbox === true || seatKey === "WAYNE";
      let seatCfg;
      let seatName;
      if (sandbox) {
        seatCfg = seats.sandbox;
        seatName = "WAYNE";
      } else {
        seatCfg = seats.seats[seatKey];
        seatName = seatKey;
        if (!seatCfg) {
          log(req, 404, ` (unmapped seat ${seatKey})`);
          return sendJson(res, 404, {
            error: `seat '${seatKey}' is not mapped to an avatar`,
            mapped_seats: Object.keys(seats.seats),
          });
        }
      }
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
        return sendJson(res, 502, { error: "liveavatar mint failed", detail: mint.data.message || String(mint.data.code) });
      }
      const sessionId = mint.data.data.session_id;
      const sessionToken = mint.data.data.session_token;
      sessions.set(sessionId, {
        sessionToken,
        seat: seatName,
        avatarId: seatCfg.avatar_id,
        sandbox,
        createdAt: Date.now(),
      });
      // Start with the session token (Bearer). Returns the LiveKit creds.
      const start = await liveavatar("/v1/sessions/start", { method: "POST", bearer: sessionToken });
      if (start.data.code !== 1000) {
        sessions.delete(sessionId);
        log(req, 502, ` (start failed: ${start.data.message || start.data.code})`);
        return sendJson(res, 502, { error: "liveavatar start failed", detail: start.data.message || String(start.data.code) });
      }
      const d = start.data.data;
      log(req, 200, ` (seat ${seatName} session ${sessionId} sandbox=${sandbox})`);
      // NOTE: session_token is deliberately NOT in this response.
      return sendJson(res, 200, {
        session_id: d.session_id,
        livekit_url: d.livekit_url,
        livekit_client_token: d.livekit_client_token,
        max_session_duration: d.max_session_duration,
        ws_url: d.ws_url ?? null,
        avatar: { id: seatCfg.avatar_id, name: seatCfg.avatar_name },
        seat: seatName,
        sandbox,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/keep-alive") {
      const body = await readBody(req);
      const sessionId = String(body.session_id || "");
      if (!sessionId) return sendJson(res, 400, { error: "session_id required" });
      const ka = await liveavatar("/v1/sessions/keep-alive", {
        method: "POST",
        body: { session_id: sessionId },
      });
      log(req, ka.data.code === 1000 ? 200 : 502, ` (keep-alive ${sessionId})`);
      return sendJson(res, ka.data.code === 1000 ? 200 : 502, {
        ok: ka.data.code === 1000,
        detail: ka.data.message || undefined,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/session-stop") {
      const body = await readBody(req);
      const sessionId = String(body.session_id || "");
      const reason = String(body.reason || "USER_CLOSED").toUpperCase();
      if (!sessionId) return sendJson(res, 400, { error: "session_id required" });
      if (!STOP_REASONS.has(reason)) {
        return sendJson(res, 400, { error: `invalid reason '${reason}'`, valid_reasons: [...STOP_REASONS] });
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
        detail: stop.data.message || undefined,
      });
    }

    log(req, 404);
    return sendJson(res, 404, { error: "not found" });
  } catch (e) {
    log(req, 500, ` (${e.message})`);
    return sendJson(res, 500, { error: "internal error", detail: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`liveavatar-minter listening on :${PORT} (key source: ${keySource()})`);
});
