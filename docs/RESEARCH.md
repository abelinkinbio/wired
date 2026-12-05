# What is known about the Mahlkönig E64 WS network interfaces

Researched 2026-12-05. Sources are community projects and Mahlkönig's own manuals. **No Mahlkönig document describes the
WebSocket protocol.** Everything about it comes from people reverse-engineering the firmware, so treat "confirmed" as
"observed by a third party on at least one unit", and re-verify on your own grinder with `bridge/e64_bridge.py probe` and `capture`.

Legend: ✅ confirmed (code that talks to a real unit, or a live test log) · 🟡 reported from static analysis of a firmware image only · ❓ unknown · 🧪 hypothesis we are making

## Sources

| # | Source | What it is |
|---|---|---|
| S1 | https://github.com/MaxRink/e64ws-scale-bridge (`docs/PROTOCOL.md`, `docs/LIVE_VALIDATION.md`, `docs/STOCK_OPTIONS.md`, `tools/e64ws_protocol.py`) | Reverse-engineering of firmware `HEM-HSG-HMI-S01 V01.16`, plus a **read-only live test** on one physical unit (2026-11-18) |
| S2 | https://github.com/ressl/mahlkoenig-e64-ws (`local_wss.py`, `analytics.py`, `const.py`) | Home Assistant integration. Its local WSS client is the clearest working example of login and reads |
| S3 | https://github.com/decentespresso/decaid/discussions/707 | MaxRink's summary of the API split (local vs Sync cloud) |
| S4 | https://github.com/tomereli/ha-mahlkoenig-sync | Home Assistant integration for the **Sync cloud** (unofficial API, field names for grind records) |
| S5 | https://github.com/Skamba/gbs-anywhere , https://github.com/panterro/gbs-anywhere-bt | Emulates the "Xenia" machine so the grinder's Grind-by-Sync works with any espresso machine |
| S6 | https://community.homey.app/t/app-pro-mahlkonig-sync-your-e64-ws-grinds-and-shots-in-homey/162956 | Homey app on the Sync cloud. States it **cannot start a grind or change settings**, and has minutes of delay |
| S7 | Mahlkönig manuals: [Software manual](https://downloads.mahlkoenig.de/Service/Mahlkoenig_E64_WS_Espresso_Home_Software_Manual.pdf), [Instructions](https://downloads.mahlkoenig.de/Service/Mahlkoenig_E64_WS_Espresso_Home_Original_instructions_EN.pdf), [Quick guide](https://downloads.mahlkoenig.de/Service/Mahlkoenig_E64_WS_quickguide_EN.pdf) | Official behaviour of the grinder, portafilter detection, web UI, user roles |
| S8 | https://github.com/kevinschweikert/ha-mahlkoenig | Integration for the **X54** (a different grinder). Notes grind-start is not exposed there. Not evidence about the E64 |

Firmware modification is out of scope. This project does not unlock the grinder, and remote start stays off.

## Interface 1: port 9997, JSON over TLS WebSocket (what Abe found)

| Fact | Status | Source |
|---|---|---|
| Local web UI is served from the grinder's own IP, in Wi-Fi station mode or access-point mode, HTTPS with a **self-signed certificate** | ✅ | S7 (manual §3), S1 live log (80→443 redirect, 443 and 9997 share one static cert) |
| 2.4 GHz Wi-Fi only | ✅ | S5, S7 |
| Login: `POST https://<ip>/rest_api/login` with JSON `{"userRole":"Owner","password":"..."}`. Success returns the token as `Authorization: Bearer <token>` | ✅ | S2 `local_wss.py`; S1 live log (an Owner password worked once set) |
| An **Owner password must be set** on the grinder for this to work (manual: 8+ chars, 1 capital, 1 lowercase, 1 digit). With an empty password `rest_api/login` answered `400 Wrong password!` | ✅ | S1 live log, S7 §2.9 |
| WebSocket: `wss://<ip>:9997/?token=<token>`. No token → closed with code 1001 | ✅ | S1 live log |
| Token is short-lived; the HA integration re-logs after 600 s | ✅ (behaviour of S2) | S2 |
| Keepalive: grinder sends `{"ping":true}`, client answers `{"pong":true}` (works even without a token) | ✅ | S1 live log, S2 |
| Envelope: request `{"type":"<Name>","msgId":<int>}`; reply `{"type":"<Name>Result","refId":<same int>,"data":{...}}` | ✅ | S1 live log (`refId=1`), S2 |
| Reads that worked on a real unit with a valid token: `RequestDriverState`, `RequestDriverConfig`, `RequestNachineInfo` (sic: "Nachine") | ✅ | S1 live log |
| `RequestLogMessages`, `RequestAdcConfig`, `RequestConfigManagerSettings` closed the socket (1001) on that unit | ✅ | S1 live log |
| `RequestDriverStateResult.data` contains `ddValueDum` (burr distance in **0.1 µm**, e.g. 951 = 95.1 µm, matches Sync cloud `dddActual` 95) | ✅ | S1 live (`ddValueDum=854/817`), S2 |
| `RequestDriverStateResult.data` also has `ntc1TempDegC`, `grindCurrentWeightGr`, `grindState` (example value `"Idle"`) | 🟡 Only seen in **unit-test fixtures** of S2 (mocks, not captures). Names are plausible but unverified | S2 `tests/test_integration.py` |
| The set of other `grindState` values | ❓ | none |
| Whether the grinder **pushes** unsolicited events on 9997 (a grind-finished message, for example) | ❓ Every known client polls | S2 polls; no one documents pushes |
| Message registry: 52 records, including 39 `GrinderAction` variants. Envelope `{"type":"GrinderAction","msgId":n,"data":{"actionType":"..."}}`. Names include `StartGrindManual`, `StartGrindGbw`, `StartGrindGbt`, `Stop`, `StartTara`, `StartCalibration`, `SetAgsaTargetDdValue`, `AddBrewEvent`, `GbsCreateReport`, and simulated knob/button input (`RcRotary*`, `RcTopLeft*`, `RcBottomLeftClick`) | 🟡 Static analysis of one firmware image | S1, S3 |
| **Grind, GBS and `AddBrewEvent` actions are development-only (`dev=1`). A stock unit closes the connection. "That gate is not bypassed by a valid Owner token."** | 🟡 Static analysis + the author's reading. The live test **did not send any `GrinderAction`**, so refusal on real stock hardware has not been observed first-hand | S1 `docs/STOCK_OPTIONS.md`, `README.md`, `LIVE_VALIDATION.md` |
| Payload keys for `StartGrindGbw`/`StartGrindGbt`/`StartGrindManual` | ❓ Not published | none |
| Whether the state tells you a portafilter is present, or which one (portafilter ids, recipe slot) | ❓ | none |
| The load cell exists and weighs the portafilter; the grinder itself recognises portafilters by weight (up to 10, tolerance 0.5 to 10 g) and **starts the assigned recipe when you insert and release the portafilter** | ✅ (official behaviour) | S7 |

## Interface 2: "port 30001 REST API for the coffee machine"

**Not found anywhere.** No manual, repo, forum or scan report mentions port 30001 on the E64 WS. What *is* documented for machine integration is different:

| Fact | Status | Source |
|---|---|---|
| "Machine to Machine" menu: Connectivity → Machine To Machine → **Enable Xenia**, then Configuration → **Edit Host** (an IP) | ✅ | S2, S5, S7 |
| In that mode the **grinder is the HTTP client**. It polls a host on **port 80** every ~2 s for `GET /api/v2/machine`, `GET /api/v2/mako`, `POST /api/v2/brewratio`, `POST /api/v2/scripts/execute`. So the grinder does not serve a REST API for the espresso machine; the machine (or an emulator) serves it to the grinder | ✅ (implemented and used by S2 and S5; S5 says tested on E64 WS) | S2, S5, S1 `docs/XENIA_GUIDE.md` |
| Purpose: Grind-by-Sync. The grinder compares reported brew time/weight with the recipe and moves the burrs itself | ✅ | S5, S7 |

So 30001 is **unverified**. It may be something Abe saw in a scan, a different interface (for example Mahlkönig's own Xenia/machine protocol), or a mis-read. First step is `nmap -p 1-65535 <grinder-ip>` from the LAN. The Profitec Go has no network interface, so even a real 30001 service would have no peer on his side.

## Interface 3: Mahlkönig Sync cloud (not asked about, but it matters)

| Fact | Status | Source |
|---|---|---|
| The grinder uploads grind events to `sync.mahlkoenig.com`; a web dashboard and app read them | ✅ | S4, S6 |
| Unofficial endpoints used by community code: login `POST /api/security-service/auth/token` (`{"username","password"}`, token lifetime about 10 min); query `POST /api/dashboard-service/shot-history/query`; grind events `…/admin-service/event/grind-event/query` | ✅ (works for S4/S6 authors) | S4, S2 `const.py` |
| Grind record fields (the **best-documented per-grind metrics**): `eventUuid`, `cloudDate`/`deviceDate`, `payload.weightActual` (mg), `weightRecipe`, `dddActual` (µm), `dddRecipe`, `durationActual` (ms), `durationRecipe`, `brewTimeRecipe`, `recipeIndex`, `recipeMode`, `recipeType`, `filterType`, `triggerMode`, `successful`, `recipeM2mLinked`, `cloudRecipeId`; brew events from the Sync Scale: `mass` (mg), `duration` (ms) | ✅ | S2 `analytics.py`, S4 |
| Device status via cloud: disc health %, motor temperature, standby, error events, firmware | 🟡 listed in S2's README and constants | S2 |
| **Delay**: a grind reaches the cloud only after the grinder uploads it, "up to a few minutes" | ✅ | S6 |
| It is an **undocumented API Mahlkönig can change any time**, and needs Abe's Sync account credentials | ✅ | S6 |
| The cloud API **cannot start a grind** | ✅ | S6 |

## Other local routes (maintenance surface)

🟡 Static analysis of the local PHP REST app lists `ping`, `check_session`, `login`, `logout`, `update_session`, `get_machine_info`, `scan_wifi`, `get_wifi_info`, `request_onboarding`, `reboot`, `get_fw_update_state`, `download_database`, `download_machine_logs` (S1/S3). The live test reports that "the database/log exports were captured", so **`download_database` is a possible local source of full grind history** (schema ❓, never published). Treat reboot/firmware/Wi-Fi routes as off limits.

## What this means for the project

1. **A 15-minute `RequestDriverState` poll does not count coffees.** The read itself is confirmed, and a sample that lands mid-grind can still be noticed, but a grind lasts seconds. No confirmed local read publishes a cumulative grind counter or a last-grind timestamp (see below). The Sync cloud does have both, behind Abe's account, and it is not what the bridge polls.
2. **Sync is the count.** The Worker cron logs in and reads grind events. Dose, grind time, burr setting, success, and `deviceDate`/`cloudDate` come from that list. `totalGrinds` is only a sanity check. The cloud cannot start a grind. Recipe writes exist in the Home Assistant client and are not used here.
3. **Remote start stays off.** Community notes say grind-start is development-gated on stock firmware, no payload is published, and the grinder's own design starts a grind when a portafilter is inserted and released. The Worker and the bridge both default to off, and this repo does not modify firmware.

## Counters and last-grind time (checked 2026-12-05)

Looked for a cumulative grind/shot counter or a last-grind timestamp on a confirmed read.

| Read | What is actually published | Counter? |
|---|---|---|
| `RequestDriverState` | Live unit returned `ddValueDum` only (S1 `LIVE_VALIDATION.md`, values 854 then 817). HA parses that burr gap. `grindState`, `grindCurrentWeightGr`, `ntc1TempDegC` appear only in S2 unit-test fixtures, not in a live capture, and none of those fixtures is a counter. | No |
| `RequestNachineInfo` (the firmware name; not `RequestMachineInfo`) | Confirmed to succeed on the live unit (S1). The HA client copies `serial` and `swVersion` from it and nothing else (`local_wss.py`, `coordinator.py`). | No |
| `RequestDriverConfig` | Confirmed to succeed on the live unit (S1). No published field list contains a grind count. | No |
| `RequestLogMessages`, `RequestAdcConfig`, `RequestConfigManagerSettings` | Closed the socket with 1001 on that unit (S1). | No |
| Other local WSS reads | S1 `tools/e64ws_protocol.py` lists the read-only registry as those six names. There is no statistics, recipe-stats, or grind-history request in that registry. | No |
| `download_database` | Named by static analysis (S1/S3). Schema never published. Not a confirmed counter. | No |
| Unsolicited WSS push | Unknown. Every known client polls (S2). No grind-finished push is documented. | No |
| Sync `POST /api/admin-service/stats/store/quick-stats` | HA sensor `total_grinds` / `total_shots` read `quick_stats.totalGrinds` and `totalShots`, with `requires_cloud=True` (S2 `sensor.py`, `const.py` `CLOUD_ADMIN_QUICK_STATS_PATH`). | Yes, cloud only |
| Sync `POST /api/admin-service/event/grind-event/query` and `GET /api/device-service/grind-event/latest` | Per-grind `eventUuid`, `deviceDate` / `cloudDate` (S2 `analytics.py`, `const.py`; S4). This is history with timestamps, not a local counter. Upload delay is "up to a few minutes" (S6). | History, cloud only |
| Sync `POST /api/admin-service/report/grind-count-report` | Named in S2 `const.py`. A cloud report, not a local read. | Cloud only |

So a 15-minute local poll cannot diff a counter. The cloud quick-stats counter and the grind-event list could, if Abe turns Sync on later. This repo does not log into Sync.

## Remote start stays off

Stock firmware is reported to gate grind-start behind a development flag (`dev=1` in MaxRink's STOCK_OPTIONS notes). A valid Owner token does not remove that gate. This repository keeps a fail-closed arm/confirm design in code and ships it switched off. It does not include firmware changes, unlock steps, or a grind-start payload.
