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
cp .dev.vars.example .dev.vars
npx wrangler d1 migrations apply coffee --local
npx wrangler dev
```

Then:

```sh
curl -s http://127.0.0.1:8787/api/status
curl -s 'http://127.0.0.1:8787/api/heatmap?year=2026'
```

`wrangler dev` uses local D1, KV, and the Durable Object. The placeholder ids are not a real account. `.dev.vars` is gitignored and is not uploaded on deploy. `npm run deploy` refuses to run; deploy stays a manual step after the placeholders are replaced.

Checks that do not need a Cloudflare account:

```sh
npm test
npm run typecheck
```

`npm run typecheck` regenerates `worker-configuration.d.ts` from `wrangler.jsonc`. That file is gitignored.

## Access service token

`/bridge/*` and `/control/*` fail closed while `ACCESS_AUD_BRIDGE` / `ACCESS_AUD_CONTROL` still start with `PLACEHOLDER`. Public reads stay open.

When you are ready to put the Worker on a hostname:

1. Create a Zero Trust Access **service token** named `coffee-bridge`. Copy the Client ID and Client Secret once. The secret belongs only in the bridge env file on the laptop.
2. Create a self-hosted Access application for that hostname, path `/bridge`. Policy: Service Auth, include that token.
3. Copy the application's AUD tag into `ACCESS_AUD_BRIDGE`, the team URL (`https://<team>.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`, and the token's client id into `BRIDGE_CLIENT_ID`. The client id is not a secret. The Worker checks it against the JWT `common_name`.
4. Repeat with a second token for `/control` if you want the hopper Shortcut. Put that AUD in `ACCESS_AUD_CONTROL` and the client id in `CONTROL_CLIENT_ID`.

The bridge sends `CF-Access-Client-Id` and `CF-Access-Client-Secret`. Access checks them and adds `Cf-Access-Jwt-Assertion`. The Worker verifies that JWT against the team JWKS, so a request that reached the Worker without Access (for example `workers.dev`) is still rejected.

For `wrangler dev` there is no Access proxy. Copy `worker/.dev.vars.example` to `worker/.dev.vars`. The bridge sends `X-Dev-Bridge-Token` only when `WORKER_WSS_URL` is localhost, and the Worker accepts it only from localhost while `DEV_BRIDGE_TOKEN` is set. The deployed var is empty.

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

Put the printed `GRINDER_CERT_SHA256` into `.env`. With `wrangler dev` already running and `.dev.vars` in place:

```sh
set -a; . ./.env; set +a
.venv/bin/python e64_bridge.py run
```

`run` logs in, opens `wss://<grinder>:9997/?token=…`, polls `RequestDriverState` about once a second, and pushes a grind to `ws://127.0.0.1:8787/bridge/ws`. Grind once on the portafilter. `/api/status` should show `caffeinated: true` for a regular hopper. The next `/api/heatmap` read includes that Lisbon day; storing a grind clears the heatmap cache.

Against a deployed Worker, point `WORKER_WSS_URL` at `wss://<your-host>/bridge/ws` and fill `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. Leave `DEV_BRIDGE_TOKEN` empty.

An always-on machine can use `bridge/e64-bridge.service`. It reads `/etc/e64-bridge.env` and stores the retry outbox in `/var/lib/e64-bridge`.

More protocol detail is in `docs/RESEARCH.md`. `pin`, `probe`, and `capture` are read-only.

```sh
.venv/bin/python -m unittest discover -s tests
```

## Capture is optional

`grindState` values other than a guessed `idle` are not confirmed on a real unit. The bridge still reports live status: any state other than idle, or a small steady rise on the load cell, is a grind. A short blip is ignored.

`python e64_bridge.py capture --minutes 5` while you grind two or three doses writes a redacted log under `bridge/captures/` (gitignored). That log is how you later lock the state names and the dose math. It is an accuracy improvement. It is not a blocker for the pill.

Sync-cloud enrichment is also off. There is no Sync client in this repo. A future import can `POST /bridge/backfill` with up to 200 grind objects; the store merges a cloud row that lands within three minutes of a local one so the day is not double-counted.

## Remote start

The arm → confirm path exists and fails closed. `REMOTE_START_MODE` is `off`. The bridge's `ENABLE_REMOTE_START` is `0`, and `START_ACTION_DATA` is empty. With those defaults the bridge never sends a grind or stop command to the grinder.

Stock firmware is reported to gate grind-start behind a development flag. This repo does not change firmware and does not ship a grind-start payload. Leave the switches off.

## Deploying later

Replace the placeholder D1 id and KV id after `wrangler d1 create coffee` and `wrangler kv namespace create CACHE`. Apply migrations with `npx wrangler d1 migrations apply coffee --remote` only when you mean to. Put the Access values into `vars`. Add the hostname route in `wrangler.jsonc` when you have one. Then `npx wrangler deploy` from `worker/`.

Queues, Analytics Engine, and R2 are not bound. D1 is the record of grinds. KV caches the two public reads. Those other products can wait.

Do not commit `.env`, `owner.pass`, `.dev.vars`, Access client secrets, or the grinder password.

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
