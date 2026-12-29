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

#### Optional: Codex command approvals

Off by default. To show the command a Codex agent waits to approve and answer it from Glance (`y` to run it once, `esc` to cancel), also add:

```js
export const GLANCE_CODEX_APPROVALS = true;
```

**Privacy:** the waiting command can contain paths, tokens or other private data, and it goes to every client that holds the Glance token (and through Tailscale Serve, to every device you let in). Turn it on only if you trust all of them.

> **Warning: any local process that can reach the port can approve.** The token and `snapshot.json` are `0600`, but every process running as you can read them, and Codex's macOS sandbox allows reads everywhere. A Codex agent whose sandbox has network access can therefore read the token, POST `screen-answer` with `allow` to `127.0.0.1:7790`, and approve its own command. Keep `GLANCE_CODEX_APPROVALS` off whenever any Codex agent runs with network access on.

While it is off, the snapshot and the stream carry no Codex command, screen text or `screen-answer` action (a waiting Codex agent shows as a plain `local:` item with its question), Reviews never reads answer files, and the server refuses `screen-answer` with `403`. When it is on, the snapshot carries `"codexApprovals": true`. Reload Relevo after changing it.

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

When an account is blocked by a usage, credit, or spending limit, `usage` prioritizes it ahead of non-blocked accounts and includes `"blocked": "<reason>"` alongside its tightest window (`window`, `used`, and `left` are `null` if the provider reported no window percentages).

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

2. **Answer a live Codex screen approval** (only with `GLANCE_CODEX_APPROVALS = true`; `screen-ask` items published directly from Reviews' screen reader, without running a blocking hook):

```sh
curl -X POST http://127.0.0.1:7790/api/action \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"screen-answer","askId":"t1.a1b2c3d4e5f60718293a4b5c","choice":"allow"}'
```

- Only single-turn `"allow"` (`Yes, proceed`) or `"deny"` (`No…`) is accepted — persistent `"Yes, and don't ask again"` options are never offered or pressed, and commands longer than 240 chars or on more than one screen line are shown read-only. Reviews presses the option's own key (`y`, `esc`), never arrows.
- The server refuses it with `403` unless the current snapshot says `"codexApprovals": true`, checks that `askId` is active in the current live `snapshot.json` (`410` if gone or expired) and writes an exclusive `0600` answer file under `~/.local/state/relevo/glance/screen-ans/` (`409` on duplicate).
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
| **Codex** | Only with `GLANCE_CODEX_APPROVALS = true`: single-turn command approvals (`"Would you like to run…"`, one line, `<= 240` chars); otherwise read-only, without the command | Hash-verified screen approval (`screen-ask` / `screen-answer`); re-checks live screen hash before pressing `Yes, proceed` or `No` |
| **Antigravity** | Read-only (listed in `items`, answered in Herdr) | No remote answer path |

## Optional: Webhook alert forwarder

Instead of writing a custom SSE client, you can forward `alert: true` items and events from the local Glance stream as minimal JSON webhooks to an HTTPS endpoint (for example your own relay, Home Assistant webhook, or an authenticated ntfy/push bridge):

```sh
# Start the background forwarder (saves 0600 config to ~/.local/state/relevo/glance/forward.json):
# Use --header-env so auth tokens stay out of shell history and ps argv.
GLANCE_WEBHOOK_AUTH="Bearer your-token" node scripts/relevo.mjs glance forward \
  --url https://hooks.example.com/relevo \
  --header-env Authorization=GLANCE_WEBHOOK_AUTH \
  --max-per-minute 10

# Or run attached to the terminal (Ctrl-C stops it; status/stop manage the background daemon):
node scripts/relevo.mjs glance forward --url https://hooks.example.com/relevo --foreground

# Check status or stop the background daemon:
node scripts/relevo.mjs glance forward status
node scripts/relevo.mjs glance forward stop
```

Options:
- `--url <https://...>`: webhook destination (`https://` required; `http://127.0.0.1[:port]` is allowed only for local testing).
- `--header "Name: value"` / `--header-env Name=ENVVAR`: repeatable custom request header (prefer `--header-env` for tokens; rejects control characters, non-ASCII ByteString values, invalid header names, and hop-by-hop headers such as `Host`, `Expect`, `Content-Length`, and `Transfer-Encoding`).
- `--max-per-minute <N>`: sliding-window per-minute rate cap (default `10`, clamped to `1..60`). Alerts over the cap wait for the next free slot and are sent if they are still active by then.
- `--port <n>` / `--home <dir>`: target local Glance port (default `7790` / `RELEVO_GLANCE_PORT`) and state home directory.
- `--foreground`: run attached to the terminal instead of spawning a detached background daemon (stops any running background daemon first; `status` and `stop` apply to the background daemon).

Options you leave out keep their saved values. The exception is a new `--url` with a different origin: the saved headers are removed, so a token never reaches a host it was not given for, and you pass `--header` / `--header-env` again if the new endpoint needs them. Only one forwarder runs per `--home`: a background start is refused while a `--foreground` one is running.

### Webhook payload & delivery rules

Each forwarded alert sends a `POST` (`Content-Type: application/json; charset=utf-8`, 10 s timeout, redirects disabled) with a minimal generic JSON body and no Glance token (use a small relay if your receiver expects Slack/Discord/Pushover-specific JSON fields):

```json
{
  "title": "app #42",
  "body": "org/app 42 Fix the login redirect octocat",
  "key": "pr:pr-https://github.com/org/app/pull/42",
  "at": 1750000000000
}
```

- **Private by default:** text that can come from a screen, a command, a path or a prompt is never sent. Only these items keep Glance's own text, and every other one, including any type added later, gets a generic `title` and no `body`:

| `key` | `title` | `body` |
|---|---|---|
| `pr:` | Repository and number (`app #42`) | Repository, number, PR title and author, from GitHub |
| `machine:` | Pressure level, or how many agents a reboot stopped | Memory, CPU and disk figures, or the stopped agents |
| `ask:` | Tool and terminal (`Bash · t1`) | Omitted: it is the raw command, path or URL |
| `local:` | `Agent s1:t1 needs you` | Omitted: it can be the agent's screen |
| `run:` | `Run needs you` or `Run is ready` | Omitted: the run's title can be its prompt, and the reason an agent's error |
| `secret:` | `Secret request needs you` (the `key` names the secret) | Omitted: an agent wrote it |
| `entry:` and others | `Relevo needs you` or `Relevo is ready` | Omitted |

- **Transition-only & deduplicated:** only items and events that enter `alert: true` are forwarded. Items suppressed while Herdr is visible on desktop (`alert: false`) never fire, even if Glance restarts and forgets it suppressed them, as long as the forwarder was running to see it. Repeated snapshots with the same active `key` do not re-send until the key clears (removed, or no longer `needs`/`ready`) and later re-alerts. A run that Glance also lists as its result (`entry:result-<id>`) sends one alert, under `run:<id>`.
- **Restarts:** sent keys are kept in `~/.local/state/relevo/glance/forward-state.json` (`0600`), so restarting the forwarder does not repeat them. It does send what appeared while it was stopped, and repeats an active alert whose `at` moved or that has none, because it may have cleared and come back. If only the Glance stream drops, an alert whose `at` moved meanwhile is sent again too.
- **Retries:** an alert counts as sent only after a `2xx`. After a network error, a timeout, a redirect, `408`, `429` or a `5xx`, the forwarder pauses 5 s (doubling up to 60 s) and tries again while the alert is still active; new alerts do not wait for that pause. Any other `4xx` is final for that alert until the forwarder restarts. `glance forward status` shows how many alerts are waiting or refused, and the last failure.
- **Codex ask keys:** a Codex ask's id is a hash of its command, which a receiver could guess and check, so `screen-ask:` and `screen-answer:` keys are sent with an HMAC of that id instead, under a random secret kept in `forward-state.json` and never sent.
- **Only current alerts:** an ask past its `expiresAt` is not sent, a snapshot more than an hour old is ignored (Herdr is most likely closed), and nothing is retried while the Glance stream is down.
- **Resilient reconnect:** subscribes to `http://127.0.0.1:<port>/api/glance?stream=1` using `~/.local/state/relevo/glance/token` and reconnects with bounded exponential backoff if the local Glance daemon restarts. The token is sent only while the Glance server that recorded itself under this `--home` is alive on that port (same process and start time), so another process that takes the port never gets it; until then the stream counts as down and `glance forward status` says why. After updating from a version that recorded no start time, restart Glance once (`glance stop`, then `glance start`).

## Integration ideas

- **SketchyBar / Raycast / Stream Deck:** subscribe to `GET /api/glance?stream=1` and render `counts.needs`, `counts.ready`, and `usage.used` without keeping Herdr focused.
- **Push notifications (ntfy, Pushover, Home Assistant):** use `node scripts/relevo.mjs glance forward --url https://...` to forward only `alert: true` transitions (already silenced while Herdr is visible on your Mac).
- **Apple Shortcuts (macOS / iOS / Watch):** poll `GET /api/glance` over Tailscale Serve to glance at PRs, Runs, and quotas, or trigger a `snooze` / `allow` action.

## Security model

- **Loopback-only binding:** refuses any bind address other than `127.0.0.1`.
- **DNS rebinding & CSRF defense:** validates `Host` before auth on every route, requires `application/json` and checks `Origin` on `POST /api/action`, sets `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and never sends wildcard CORS.
- **Stale snapshots:** Reviews rewrites `snapshot.json` at least every 30 s while a Claude or Codex ask is listed. When the file is missing, or older than 90 s (Glance turned off, Herdr quit), the server keeps the rest of the last snapshot but lists no ask and refuses `answer` and `screen-answer` with `410`. That snapshot says `"asksHidden": true`, so the forwarder keeps those alerts and does not send them again when Reviews is back. After the Mac wakes, answers can fail with `410` for up to about 15 s, until Reviews rewrites the snapshot.
- **Fail-closed files & PIDs:** state directories are `0700`, token/snapshot/config/PID files are `0600`, all reads use `O_NOFOLLOW`, snapshot payloads are never passed in shell `argv`, and `glance stop` / `glance forward stop` verify the process command line and exact `--home <dir>` match before sending `SIGTERM`.
- **External webhook forwarding:** enabling `glance forward` transmits the `key` and time of each alert, the titles of your PRs and machine events to the webhook URL you configure. Commands, paths, prompts, run titles and screen text are left out, but a `key` still names PR URLs, terminals, secrets, and the repository and base branch of a failing base (`entry:systemic-…`), so point it only at a private, authenticated endpoint. Only `https://` URLs (and `http://127.0.0.1` for local testing) without embedded credentials are permitted, HTTP redirects are rejected (`redirect: "error"`), and the webhook URL and custom headers are stored strictly in `0600` `~/.local/state/relevo/glance/forward.json` (never passed in the background daemon's `argv` or environment).
