# Glance Feed (opt-in HTTP + SSE API)

An optional, loopback-only live feed (`<= 15 KiB`) exposing Relevo's own queue state over HTTP and Server-Sent Events (SSE) for external tools — menu bars (SketchyBar, Raycast, Stream Deck), Apple Shortcuts, Home Assistant, or lightweight scripts — without scraping terminals or exposing full control of your machine.

Off by default: unless `GLANCE_ENABLED = true` is set in `config.js`, Relevo allocates nothing, writes nothing to disk, and starts no server.

## When to use it vs. Herdr's official mobile app

Herdr's official mobile app already connects directly to `herdr-core` to inspect and control live terminals and agents. Glance does not replace it; it exposes the **Relevo layer** that `herdr-core` itself does not know about:

| Capability | Herdr mobile app | Glance feed |
|---|---|---|
| Live terminals & agents (`herdr-core`) | Native, full interactive control | Compact summary (`<= 15 KiB`) + single-turn Allow/Deny on short commands |
| GitHub PR queue (`Needs me`, `Ready`, `In flight`, snoozes) | No | Yes |
| Relevo Runs (`writer -> tests -> reviewer`, `stuck`, `stoppedWhy`) | No | Yes |
| Consolidated account quotas (tightest window across Claude/Codex/AGY) | No | Yes |
| Machine health pressure & post-reboot dropped agents | No | Yes |
| Ready-made UI | Yes (native app) | No — HTTP/SSE API for your own clients |

## Setup

### 1. Enable snapshot export

Add to `~/.config/herdr-app/mods/relevo/config.js` (preserved when Settings rewrites `config.js`):

```js
export const GLANCE_ENABLED = true;
```

When enabled, Reviews atomically writes `~/.local/state/relevo/glance/snapshot.json` (`0600`) whenever the queue changes (plus a lightweight heartbeat while the Herdr window is visible).

### 2. Start the local daemon

```sh
node scripts/relevo.mjs glance start
# Check status or stop:
node scripts/relevo.mjs glance status
node scripts/relevo.mjs glance stop
```

By default it binds strictly to `127.0.0.1:7790` and generates a random 32-byte Bearer token at `~/.local/state/relevo/glance/token` (`0600`). Use `--port <1024..65535>` or `RELEVO_GLANCE_PORT` to choose another port.

### 3. Optional: expose over your tailnet with Tailscale Serve

```sh
node scripts/relevo.mjs glance start \
  --tailscale \
  --tailscale-user you@example.com \
  --tailscale-host your-mac.tailnet.ts.net

tailscale serve --bg http://127.0.0.1:7790
```

In `--tailscale` mode, `--tailscale-user` is mandatory and **both** the Bearer token and a matching `Tailscale-User-Login` header are required on every request. Passing `--tailscale-host` also pins the allowed `Host` and `Origin` headers to that exact tailnet hostname.

## Endpoints

Every endpoint requires `Authorization: Bearer <token>` and a valid `Host` header (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`, or the pinned `--tailscale-host`).

### `GET /api/glance`

Returns the current snapshot JSON (`503` until Reviews writes the first snapshot). Supports conditional polling via `ETag` / `If-None-Match` (`304 Not Modified`).

```sh
TOKEN=$(cat ~/.local/state/relevo/glance/token)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7790/api/glance | jq
```

Example response shape (`format: 1`):

```json
{
  "format": 1,
  "v": "1a2b3c-4d5e6f",
  "urgent": "9z8y7x-6w5v4u",
  "at": 1750000000000,
  "windowVisible": false,
  "lastVisibleAt": 1749999950000,
  "suppressAlerts": false,
  "counts": { "needs": 2, "ready": 1, "working": 3, "done": 4 },
  "order": ["needs", "ready", "working", "done"],
  "groups": [
    { "kind": "needs", "label": "Needs me", "count": 2 },
    { "kind": "ready", "label": "Ready", "count": 1 },
    { "kind": "working", "label": "In flight", "count": 3 },
    { "kind": "done", "label": "Done", "count": 4 }
  ],
  "items": [
    {
      "key": "ask:t1.1750000000.12345",
      "kind": "needs",
      "type": "ask",
      "title": "Bash · t1",
      "body": "npm test",
      "at": 1750000000000,
      "expiresAt": 1750000590000,
      "alert": true,
      "answer": {
        "askId": "t1.1750000000.12345",
        "choices": [
          { "id": "allow", "label": "Allow once" },
          { "id": "deny", "label": "Deny" }
        ]
      }
    }
  ],
  "events": [],
  "usage": { "account": "personal", "window": "5h", "used": 62, "left": 38, "resetsAt": 1750005000000 }
}
```

### `GET /api/glance?stream=1`

`text/event-stream` (up to 16 concurrent clients, keepalive `: ping` every 25 s, automatic disconnect on slow/stalled buffers):

```sh
curl -N -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:7790/api/glance?stream=1"
```

Delivery rules:
- **Urgent changes** (`needs`/`ready` count moved, or an `alert: true` item/event changed): pushed **immediately**.
- **Routine changes** (`working`/`done` count, quota usage, status text): throttled to **at most once every 60 s**.
- **Desktop visibility suppression:** alerts that arrive while the Herdr window is visible (or within 15 s of hiding) are emitted with `"alert": false` so companions can list them without buzzing while you are already looking at the Mac.

### `POST /api/action`

Requires `Content-Type: application/json`, payload `<= 4 KiB`, and a strict allowlist of three actions only (never arbitrary terminal input or shell commands):

1. **Answer a pending Claude Code `PermissionRequest` hook ask** (only single-turn `allow`/`deny`, live responder PID verified, atomic exclusive write so duplicate taps return `409`; pending asks include `expiresAt`, waiting up to 590 s by default inside Claude Code's 600 s hook timeout, and expired asks return `410`):

```sh
curl -X POST http://127.0.0.1:7790/api/action \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"answer","askId":"t1.1750000000.12345","choice":"allow"}'
```

`choice: "deny"` also accepts an optional `"note"` (up to 500 chars). Commands longer than 240 chars are omitted from `answer` and shown read-only so you never approve a truncated command remotely.

2. **Answer a live Codex screen approval** (`screen-ask` items published directly from Reviews' screen reader, without running a blocking hook):

```sh
curl -X POST http://127.0.0.1:7790/api/action \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"screen-answer","askId":"t1.a1b2c3d4e5f60718293a4b5c","choice":"allow"}'
```

- Only single-turn `"allow"` (`Yes, proceed`) or `"deny"` (`No…`) is accepted — persistent `"Yes, and don't ask again"` options are never offered or pressed, and commands longer than 240 chars or on more than one screen line are shown read-only. Reviews presses the option's own key (`y`, `esc`), never arrows.
- The server checks that `askId` is active in the current live `snapshot.json` (`410` if gone or expired) and writes an exclusive `0600` answer file under `~/.local/state/relevo/glance/screen-ans/` (`409` on duplicate).
- Before Reviews sends any keypress, it re-reads the live terminal screen and verifies that the displayed command's SHA-256 prompt hash still matches `askId`. The hash includes when the agent became blocked, so the same command asked again is a new ask and an old answer never applies to it; answers older than 2 minutes are discarded. If the prompt changed or cleared, Reviews sends nothing, renames the answer file to `<askId>.claimed` (deleted after 10 minutes), and emits an `"Ignored stale remote answer"` event in Glance.

3. **Snooze a Reviews item** (`minutes`: integer `1..1440`, default `30`, synced with `~/.local/state/relevo/snoozed.json`):

```sh
curl -X POST http://127.0.0.1:7790/api/action \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"snooze","id":"pr-https://github.com/org/repo/pull/42","minutes":60,"label":"repo #42"}'
```

## Remote approvals by provider

| Provider | Answerable from Glance | Mechanism |
|---|---|---|
| **Claude Code** | Single-turn tool permissions (`<= 240` chars, excluding plans & multi-choice questions) | `PermissionRequest` hook responder (`ask` / `answer`) |
| **Codex** | Single-turn command approvals (`"Would you like to run…"`, one line, `<= 240` chars) | Hash-verified screen approval (`screen-ask` / `screen-answer`); re-checks live screen hash before pressing `Yes, proceed` or `No` |
| **Antigravity** | Read-only (listed in `items`, answered in Herdr) | No remote answer path |

## Integration ideas

- **SketchyBar / Raycast / Stream Deck:** subscribe to `GET /api/glance?stream=1` and render `counts.needs`, `counts.ready`, and `usage.used` without keeping Herdr focused.
- **Push notifications (ntfy, Pushover, Home Assistant):** listen to the SSE stream and forward only items/events where `alert === true` (already silenced while Herdr is visible on your Mac).
- **Apple Shortcuts (macOS / iOS / Watch):** poll `GET /api/glance` over Tailscale Serve to glance at PRs, Runs, and quotas, or trigger a `snooze` / `allow` action.

## Security model

- **Loopback-only binding:** refuses any bind address other than `127.0.0.1`.
- **DNS rebinding & CSRF defense:** validates `Host` before auth on every route, requires `application/json` and checks `Origin` on `POST /api/action`, sets `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and never sends wildcard CORS.
- **Fail-closed files & PIDs:** state directories are `0700`, token/snapshot/PID files are `0600`, all reads use `O_NOFOLLOW`, snapshot payloads are never passed in shell `argv`, and `glance stop` verifies the process command line matches `glance-server.mjs serve --home <dir>` before sending `SIGTERM`.
