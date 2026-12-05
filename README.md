# Is Abe Caffeinated?

Live answer for Abe's blog: has he had a non-decaf coffee in the last two hours? The same store keeps a coffees-per-day heatmap and the dose, grind time, burr setting, decaf flag, success flag, and timestamps for each grind.

The grinder is a Mahlkönig E64 WS on the home Wi-Fi. A small Python bridge on the same LAN polls it and pushes events out. The Cloudflare Worker holds the public read API. This repo is the Worker and the bridge. The blog is a separate project.

Nothing here has been deployed. Every Cloudflare id in `worker/wrangler.jsonc` is a placeholder.

## How it fits together

```mermaid
flowchart LR
  G["E64 WS<br/>https login, wss :9997"]
  B["Bridge on the LAN<br/>e64_bridge.py"]
  A["Cloudflare Access<br/>service token"]
  W["Worker"]
  H["Durable Object CoffeeHub<br/>live state and 2h alarm"]
  D[("D1 grinds")]
  K[("KV status and heatmap")]

  G <-->|"poll RequestDriverState"| B
  B -->|"outbound WSS"| A --> W
  W <--> H
  H --> D
  H --> K
  Blog["Blog, separate repo"] -->|"GET /api/status and /api/heatmap"| W
  W --> K
  W --> D
```

The bridge only dials out. It does not open a port and it does not need a Tunnel for this path.

Dates and "today" use **Europe/Lisbon**.

## Public API

Both paths are GET, JSON, and public. `/api/coffee/status` and `/api/coffee/heatmap` are the same responses, so either the short path or the older prefix works.

### `GET /api/status`

```json
{
  "caffeinated": true,
  "windowMinutes": 120,
  "lastCoffeeAt": 1764921600000,
  "expiresAt": 1764928800000,
  "grindsToday": 2,
  "grinderState": "idle",
  "bridgeOnline": true,
  "updatedAt": 1764922000000
}
```

| Field | Meaning |
|---|---|
| `caffeinated` | True when a **regular** coffee ended less than `windowMinutes` ago. Decaf does not flip it. A purge or a failed grind does not either. |
| `lastCoffeeAt`, `expiresAt`, `updatedAt` | Unix milliseconds, UTC. `expiresAt` is `lastCoffeeAt + 2h`. |
| `grindsToday` | Real coffees, decaf included, whose local date is today in Lisbon. |
| `grinderState` | `idle`, `grinding`, or `unknown`. |
| `bridgeOnline` | The bridge socket is up and a state sample arrived in the last 90 seconds. |

The Worker caches this in KV. If the two-hour window has passed, a cached copy is returned with `caffeinated: false` without waiting for the Durable Object alarm. After midnight in Lisbon the cache is ignored and the hub is read again.

### `GET /api/heatmap?year=2026`

`year` defaults to the current year in Lisbon. Allowed range is 2020–2100.

```json
{
  "year": 2026,
  "tz": "Europe/Lisbon",
  "days": [{ "d": "2026-12-05", "n": 3, "decaf": 1 }],
  "total": 3
}
```

`d` is `YYYY-MM-DD` in Lisbon. `n` is every real coffee that day, decaf included. `decaf` is how many of those `n` were decaf. Days with no coffee are omitted; the blog fills the empty squares. `total` is the sum of `n`.

`GET /` returns the two paths. `GET /api/live` is an optional WebSocket of the same status object (`{"t":"status","status":{...}}`).

## What is stored

One preset, one hopper. There is no recipe-slot map and no per-drinker map.

Each row in D1 `grinds` keeps:

| | |
|---|---|
| Time | `ts` (end), `started_ts`, `local_date`, `local_hour` in Europe/Lisbon |
| Dose | `dose_mg`, `dose_target_mg` |
| Time on the burrs | `grind_ms`, `grind_target_ms` |
| Setting | `dd_dum` (burr gap in 0.1 µm, the grinder's `ddValueDum`), `dd_target_um` |
| Flags | `is_decaf`, `successful`, `counts_as_coffee` |
| Optional | `motor_temp_c`, `bean_id`, `caffeine_mg_est` (rough, 0 for decaf), `raw_json` |

Dose from the local bridge is the peak load-cell reading during the grind. That is a best-effort guess until a capture shows what the scale is actually reporting. The status pill only needs "a regular grind happened".

Decaf is a hopper flag. Set `HOPPER_DECAF=0` or `1` on the bridge, or `POST /control/hopper` once Access is in place (`docs/IOS_SHORTCUT.md`).

## Worker, locally

From `worker/`:

```sh
npm ci
npx wrangler d1 migrations apply coffee --local
npx wrangler dev
```

Then:

```sh
curl -s http://127.0.0.1:8787/api/status
curl -s 'http://127.0.0.1:8787/api/heatmap?year=2026'
```

`wrangler dev` uses local D1, KV, and the Durable Object. The placeholder ids are not a real account. `npm run deploy` refuses to run; deploy stays a manual step after the placeholders are replaced. Public reads work on localhost. `/bridge/*` and `/control/*` do not: they require an Access JWT, and `wrangler dev` does not inject one.

Checks that do not need a Cloudflare account:

```sh
npm test
npm run typecheck
```

`npm run typecheck` regenerates `worker-configuration.d.ts` from `wrangler.jsonc`. That file is gitignored.

## Access service token

The bridge authenticates to the Worker with a Cloudflare Access service token and nothing else. It sends two headers:

```
CF-Access-Client-Id: <client id>
CF-Access-Client-Secret: <client secret>
```

Access checks that pair and adds `Cf-Access-Jwt-Assertion`. The Worker validates that JWT on every `/bridge/*` and `/control/*` request (signature, issuer, audience). `/bridge/*` also requires the JWT `common_name` to be `BRIDGE_CLIENT_ID`, so a human login or a different service token cannot ingest. `/control/*` accepts that app's service token or Abe's Access login. There is no second shared secret and no open ingest. While the audience values still start with `PLACEHOLDER`, both prefixes answer 401.

Public `GET /api/status` and `GET /api/heatmap` stay open. They are reads.

When you are ready to put the Worker on a hostname:

1. Create a Zero Trust Access **service token** named `coffee-bridge`. Copy the Client ID and Client Secret once. The secret belongs only in the bridge env file on the laptop.
2. Create a self-hosted Access application for that hostname, path `/bridge`. Policy: Service Auth, include that token.
3. Copy the application's AUD tag into `ACCESS_AUD_BRIDGE`, the team URL (`https://<team>.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`, and the token's client id into `BRIDGE_CLIENT_ID`. The client id is not a secret.
4. Repeat with a second token for `/control` if you want the hopper Shortcut. Put that AUD in `ACCESS_AUD_CONTROL` and the client id in `CONTROL_CLIENT_ID`.

## Bridge on a laptop

The laptop has to be on the same LAN as the grinder. The grinder itself is 2.4 GHz Wi-Fi. Set an Owner password on the grinder first (8+ characters, upper, lower, and a digit) and give it a DHCP reservation.

```sh
cd bridge
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python e64_bridge.py selftest
cp .env.example .env
umask 077
printf '%s' 'the-owner-password' > owner.pass
set -a; . ./.env; set +a
.venv/bin/python e64_bridge.py pin
```

Put the printed `GRINDER_CERT_SHA256` into `.env`, and set `WORKER_WSS_URL` plus the Access client id and secret. Then:

```sh
set -a; . ./.env; set +a
.venv/bin/python e64_bridge.py run
```

`run` logs into the grinder (`POST /rest_api/login`), holds `wss://<grinder>:9997/?token=…` open, and answers `{"ping":true}` with `{"pong":true}`. About every 9 minutes it logs in again so the grinder token does not expire between polls. `RequestDriverState` runs every `POLL_INTERVAL_S` seconds (default 900, fifteen minutes). There is no 1-second burst.

An always-on machine can use `bridge/e64-bridge.service`. It reads `/etc/e64-bridge.env` and stores the retry outbox in `/var/lib/e64-bridge`.

More protocol detail is in `docs/RESEARCH.md`. `pin`, `probe`, and `capture` are read-only.

```sh
.venv/bin/python -m unittest discover -s tests
```

## What a 15-minute poll misses

A grind lasts seconds. Sampling `RequestDriverState` every 15 minutes does not see it, and no confirmed local read gives a number to diff instead.

Checked against `docs/RESEARCH.md` and the community clients:

- The live unit's `RequestDriverState` published `ddValueDum` only (MaxRink `docs/LIVE_VALIDATION.md`). It did not publish a grind count or a last-grind time.
- `RequestNachineInfo` succeeded on that unit. The Home Assistant client reads `serial` and `swVersion` from it (`local_wss.py`, `coordinator.py`), not a counter.
- `RequestDriverConfig` succeeded too, with no published grind counter.
- The read-only WSS registry is those requests plus three that closed the socket (`RequestLogMessages`, `RequestAdcConfig`, `RequestConfigManagerSettings`). There is no statistics or grind-history request in `tools/e64ws_protocol.py`.
- `download_database` might hold history. Its schema is unpublished.
- Whether the grinder pushes a grind-finished frame is unknown. Every known client polls.

The cloud does have a counter and a history. Sync `quick-stats` exposes `totalGrinds` and `totalShots` (`sensor.py` marks them `requires_cloud=True`). Sync grind-event query exposes each grind's `eventUuid` and `deviceDate` / `cloudDate`. That API is unofficial, needs Abe's Sync account, and is not called by this bridge.

So with the default poll, `/api/status` stays not caffeinated and `/api/heatmap` stays empty unless a sample happens to land in the middle of a grind. That is not "up to 15 minutes late". The coffees are missed. The Worker still applies the 2-hour window and the Lisbon day to any grind event that does arrive (a manual `/bridge/backfill`, or a future Sync import).

**Best alternative that is actually confirmed:** poll Sync `quick-stats` or the grind-event query every 15 minutes, diff `totalGrinds` or new `eventUuid`s, and stamp each new coffee with `deviceDate` when the event has one, otherwise with the poll time. The pill would then lag by the cloud upload (a few minutes) plus up to 15 minutes. Say if that account should be wired in.

**Best local alternative, not confirmed:** keep this socket open and do not poll, only listen. The bridge already holds the socket and will record an unsolicited frame that looks like driver state. Nothing documents that the grinder sends one. `python e64_bridge.py capture --minutes 5 --no-poll` while grinding is how to find out. Until that capture shows a push or a counter, faster `RequestDriverState` polling is the only confirmed local way to notice a grind.

## Remote start

The arm → confirm path exists and fails closed. `REMOTE_START_MODE` is `off`. The bridge's `ENABLE_REMOTE_START` is `0`, and `START_ACTION_DATA` is empty. With those defaults the bridge never sends a grind or stop command to the grinder.

Stock firmware is reported to gate grind-start behind a development flag. This repo does not change firmware and does not ship a grind-start payload. Leave the switches off.

## Deploying later

Replace the placeholder D1 id and KV id after `wrangler d1 create coffee` and `wrangler kv namespace create CACHE`. Apply migrations with `npx wrangler d1 migrations apply coffee --remote` only when you mean to. Put the Access values into `vars`. Add the hostname route in `wrangler.jsonc` when you have one. Then `npx wrangler deploy` from `worker/`.

Queues, Analytics Engine, and R2 are not bound. D1 is the record of grinds. KV caches the two public reads. Those other products can wait.

Do not commit `.env`, `owner.pass`, Access client secrets, or the grinder password.

## Layout

```
worker/                 Worker (TypeScript)
  wrangler.jsonc        placeholder bindings
  migrations/0001_init.sql
  src/                  router, CoffeeHub, ingest, Access check
  test/                 node:test
bridge/                 Python bridge
  e64_bridge.py         pin, probe, capture, run, selftest
  tests/                detector and a mock grinder
docs/RESEARCH.md        confirmed protocol vs best-effort guesses
docs/IOS_SHORTCUT.md    pre-flight and hopper Shortcuts
```
