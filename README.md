# LiveAvatar Session Minter

Server-side HeyGen LiveAvatar session minter for the Rich Gang AI
Collective Council. **Local only — not deployed, not pushed.**

## Why a server is needed

The Council page is purely static (Cloudflare static-assets worker, no
server), and the LiveAvatar API key must never ship to the browser. This
service mints FULL session tokens and starts the LiveKit session
server-side, then hands the browser only the LiveKit credentials it needs
to join the room. The LiveAvatar `session_token` **never leaves the
server** — it is kept in-memory keyed by `session_id`.

## Run

```sh
node server.js          # listens on :3000 (PORT env to change)
```

No dependencies, no install step (Node ≥ 20, built-in `fetch` + `http`).

### API key supply

1. **Deploy-time (required on any host):** `LIVEAVATAR_API_KEY` env var.
   Set it in the host's env / Vercel env vars. Never write the key to a
   file, a log, or a command argument.
2. **Local dev only:** if the env var is absent, the server fetches a
   fresh dynamic-credential surrogate per upstream call from the local
   authd unix socket (`/run/hatch/auth/authd.sock`, credential
   `custom.liveavatar`) and sends the `hsurr:...` value as the `X-API-KEY`
   header; the runtime swaps it for the real key on egress to the
   registered host `api.liveavatar.com`. This works in a long-running
   server **locally** because a fresh surrogate is fetched for every
   call (verified live 2026-12-12). It does **not** exist on a deployed
   host, so deployment must use (1).

`GET /api/health` reports which source is in use (`key_source`).

### CORS

Allowed origins come from `CORS_ORIGINS` (comma-separated). Default:
`https://rich-gang-ai.vercel.app, http://localhost:3000,
http://localhost:5173, http://127.0.0.1:3000`. Set it to the real Council /
Room origin at deploy time.

## Endpoints (all JSON)

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | `{ok, liveavatar: "reachable"\|"down", key_source}` — no secrets |
| GET | `/api/avatars` | Verified ACTIVE public avatars `{id, name, preview_url, default_voice:{id,name}}`, cached 10 min server-side |
| POST | `/api/launch-form` | `{seat}` (or `{sandbox:true}` / `{seat:"WAYNE"}`) → mints FULL token, starts session, returns `{session_id, livekit_url, livekit_client_token, max_session_duration, ws_url, avatar:{id,name}, seat, sandbox}` |
| POST | `/api/keep-alive` | `{session_id}` → proxies keep-alive (call every 2–3 min; 5-min idle timeout) |
| POST | `/api/session-stop` | `{session_id, reason}` → proxies stop. `reason` must be one of: `UNKNOWN, USER_DISCONNECTED, SERVER_ERROR, IDLE_TIMEOUT, NO_CREDITS, USER_CLOSED, AVATAR_DELETED, MAX_DURATION_REACHED, ZOMBIE_SESSION_REAP, AGENT_HANG_UP, DISPATCH_FAILED` (default `USER_CLOSED`; free text is rejected by LiveAvatar with HTTP 422) |

Unmapped seats return HTTP 404 with the mapped seat list.

### Abuse caps + shutdown (RGAP round 2)

Global fixed-window rate limits protect the provider account even in
open (no-bearer) mode: launches 60/min, other POSTs 300/min, GETs
240/min; at most 64 active sessions and 16 concurrent launches
(HTTP 429 + `Retry-After` beyond that). On SIGTERM/SIGINT the server
stops accepting, best-effort stops every session it minted (bounded
8s), then force-closes lingering sockets — a deploy cannot leave
avatars burning credits or hang on keep-alive connections. Set
`MINTER_BEARER_TOKEN` (long random, ≥16 chars) on the deploy host;
the server warns at boot when it is unset or short.

## Seat → avatar map (`seats.json`)

Only ids verified ACTIVE via `GET /v1/avatars/public` on 2026-12-12
(all 321 public avatars were ACTIVE). No `Freddy`, `Rich` or `Prime`
avatar exists in the public catalog, so PRIME and FREDDY are stand-in
picks — swap the id/voice in `seats.json` if Richard picks other faces.

| Seat | Avatar | Avatar id | Voice |
|---|---|---|---|
| EMMA | Emma (Friendly) | `10ba14ab-3911-4b89-8dfd-86b5ba25876f` | Emma `45c47e6a-50a4-4dd1-9abe-b080b599e074` |
| PRIME (Chosen One Rich / The Host) | Anthony in Black Suit | `38ad67ed-98f0-407c-a2d2-4f0998b306fc` | Anthony `c466083f-30f0-465b-a836-0b77abfe7956` |
| FREDDY (greeter) | Adam (Friendly) | `201f54fe-71a9-449d-b558-26c36badd868` | Adam `de4c0247-0ea3-4387-a878-279b72926e1b` |

One LiveAvatar context is shared by all launches (created 2026-12-12):
**`b6dd62ec-d155-4c83-83d1-2d7d46eea344`** — "Rich Gang AI Collective
Council" (direct spoken sentences, no lists/markdown/emojis, never claims
to be human). Without a `context_id` the FULL avatar is
silent/restricted, so every launch passes this context in
`avatar_persona`. All other Council seats stay unmapped until Richard
picks avatars for them.

## Speak: no server REST endpoint (by design)

The v3 spec's `/api/avatar-speak` and `/api/speak` server routes **do
not exist** in LiveAvatar and are intentionally not faked here. In FULL
mode the avatar speaks via LiveKit data-channel events on topic
`agent-control` sent by the browser client after joining the room with
`livekit_client_token`: `avatar.speak_text`, `avatar.speak_response`,
`avatar.interrupt`. The client side must implement those events.

## Live verification (2026-12-12, all via the surrogate pattern)

- Credits before: **10.0**. Credits after all verification: **10.0**
  (0 consumed — the one real session ran ~6 s; FULL is 2 credits/min
  per docs, so a full 2-min session would presumably cost ~4).
- Context created: `POST /v1/contexts` → code 1000, id above.
- Sandbox (Wayne `dd73ea75-1218-4ef3-92ce-606d5f7fbc0a`, free,
  max 60 s): mint code 1000 → start HTTP 201 code 1000
  (`livekit_url wss://heygen-feapbkvq.livekit.cloud`,
  `livekit_client_token` present, `max_session_duration` 60,
  `ws_url` null) → keep-alive code 1000 → stop code 1000.
- Real EMMA: mint code 1000 (token present) → **one** brief start
  HTTP 201 code 1000 (same LiveKit shape, `max_session_duration` 120)
  → stop code 1000 after 6.1 s.
- **Stop auth: `X-API-KEY` works** (reference page was right; the skill
  guide's Bearer form was not needed and not tested).
- `POST /v1/sessions/token` in FULL mode requires exactly one of
  `avatar_persona` or `voice_agent` (else HTTP 422), and sandbox
  `max_session_duration` caps at 60 s (120 s → HTTP 400).
- Response codes are 1000 live (docs show 100 — accept both).
- Two transient failures seen and not hidden: one Cloudflare HTTP 403
  `error code: 1010` (bad browser / User-Agent) on a rapid repeat mint,
  fixed by sending a browser User-Agent; one single `401 Invalid API
  key` on a write while reads kept working, which did not recur on the
  identical retry — treated as transient, not as a key problem.
- Local service check: started with no env key (surrogate mode);
  `/api/health`, `/api/avatars`, `/api/launch-form` (sandbox),
  `/api/keep-alive`, `/api/session-stop` all exercised via curl; no
  key/surrogate/token appears in server logs or responses.

## Still blocked / unverified

- **Not deployed anywhere** (by instruction). Deploy target undecided:
  the wick-agent-app Express server was not adopted — a fresh focused
  zero-dependency service was cleaner than grafting onto a small OpenAI
  job runner. At deploy time Richard must supply the key via secure
  entry / Vercel env (`LIVEAVATAR_API_KEY`) and set `CORS_ORIGINS`.
- No browser client has joined a LiveKit room yet — the data-channel
  speak events (`avatar.speak_text` etc.) are documented, not yet proven
  live end-to-end. The Council page integration is still to build.
- LiveKit `livekit_agent_token` came back empty in both starts; the
  client joins with `livekit_client_token` only.
- `ws_url` is null in start responses; the client uses `livekit_url`.
- Only 3 of 13 Council seats are mapped (EMMA, PRIME, FREDDY).
  The other 10 seats need Richard's avatar picks.
- Billing granularity unverified: a 6 s FULL session cost 0 credits;
  what a 61 s or full 2-min session costs was not measured (would burn
  ~2–4 of the 10 monthly free credits).

---

## Rights reserved

© Rich Gang AI Productions. All rights reserved. Viewing this repository grants no right to use the code, IP, characters, brand, or artwork. Those rights transfer only through a sale.
