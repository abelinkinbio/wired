#!/usr/bin/env python3
"""
e64_bridge.py: outbound bridge between a Mahlkönig E64 WS on the home LAN and the
is-abe-caffeinated Worker.

Coffees are counted by the Worker Sync cron, not by this process. Local
RequestDriverState polling is off unless POLL_INTERVAL_S is set above 0.
The bridge stays for a future remote start. Nothing at home listens. The
uplink, when used, authenticates only with a Cloudflare Access service token.

Confirmed protocol (see docs/RESEARCH.md): POST https://<ip>/rest_api/login,
wss://<ip>:9997/?token=..., {"type","msgId"} / "<Type>Result" + refId, ping/pong,
RequestDriverState / RequestDriverConfig / RequestNachineInfo, ddValueDum.

The grind-state vocabulary is still best-effort: a state other than idle, or a small
steady weight rise, counts as a grind. `capture` records a real session so that
detection can be tightened later. Live status does not wait on that capture.

Remote start ships off. The bridge sends a grind command only when ENABLE_REMOTE_START=1
and START_ACTION_DATA is set, and the Worker only asks when REMOTE_START_MODE is not off.

Subcommands:  pin | probe | capture | run | selftest
"""
from __future__ import annotations

import argparse, asyncio, hashlib, json, logging, os, re, ssl, sys, time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable
import aiohttp

log = logging.getLogger("e64-bridge")
VERSION = "0.3.0"
# The Home Assistant client re-logs after about 600s. Refresh earlier so a slow
# poll does not keep using an expired grinder token. Ping/pong stays on the socket
# the whole time; it does not depend on the poll interval.
TOKEN_REFRESH_S = 540
WS_HEARTBEAT_S = 20.0

# ───────────────────────────── config ─────────────────────────────

def env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()

def read_secret_file(path: str) -> str:
    return Path(path).read_text().strip() if path else ""

SECRET_KEY_RE = re.compile(r"(serial|mac|ssid|psk|pass|token|secret|uuid|imei|hmi)", re.I)

def redact(obj: Any) -> Any:
    """Redact anything that looks identifying before it is printed, logged or saved."""
    if isinstance(obj, dict):
        return {k: ("<redacted>" if SECRET_KEY_RE.search(k) and not isinstance(v, (dict, list)) else redact(v)) for k, v in obj.items()}
    if isinstance(obj, list):
        return [redact(v) for v in obj]
    return obj

def now_ms() -> int:
    return int(time.time() * 1000)

def safe_err(exc: BaseException) -> str:
    """Keep tokens out of logs. The grinder URL carries the session token as a query param."""
    return re.sub(r"token=[^&\s'\"]+", "token=<redacted>", str(exc))[:300]

# ───────────────────────────── grinder client ─────────────────────────────

class GrinderError(Exception): ...

class GrinderClient:
    """Talks the CONFIRMED subset of the local protocol. See module docstring."""

    def __init__(self, host: str, password: str, role: str = "Owner", wss_port: int = 9997,
                 cert_sha256: str = "", capture: Callable[[str, Any], None] | None = None, rest_port: int = 443):
        self.host, self.password, self.role, self.wss_port, self.rest_port = host, password, role, wss_port, rest_port
        self.fingerprint = bytes.fromhex(cert_sha256) if cert_sha256 else None
        self.capture = capture or (lambda direction, frame: None)
        self._msg_id = 0
        self._waiters: dict[int, asyncio.Future] = {}
        self._session: aiohttp.ClientSession | None = None
        self.ws: aiohttp.ClientWebSocketResponse | None = None
        self.on_unsolicited: Callable[[dict], None] = lambda m: None
        self._reader: asyncio.Task | None = None

    def _ssl(self):
        if self.fingerprint:
            return aiohttp.Fingerprint(self.fingerprint)
        log.warning("GRINDER_CERT_SHA256 not set: TLS verification is OFF (self-signed cert). Run `pin` and set it.")
        return False

    async def login(self) -> str:
        assert self._session
        # CONFIRMED shape (ressl/mahlkoenig-e64-ws local_wss.py): JSON body, token comes back as 'Authorization: Bearer ...'
        async with self._session.post(
            f"https://{self.host}:{self.rest_port}/rest_api/login",
            json={"userRole": self.role, "password": self.password},
            ssl=self._ssl(), timeout=aiohttp.ClientTimeout(total=15),
        ) as r:
            if r.status in (400, 401, 403):
                raise GrinderError(f"login rejected (HTTP {r.status}). Is an Owner password set on the grinder?")
            r.raise_for_status()
            auth = r.headers.get("Authorization", "")
            if auth.startswith("Bearer "):
                return auth.removeprefix("Bearer ").strip()
            body = await r.json(content_type=None)
            tok = (body or {}).get("token") or (body or {}).get("access_token")
            if not tok:
                raise GrinderError("login succeeded but returned no bearer token")
            return tok

    async def __aenter__(self):
        self._session = aiohttp.ClientSession()
        try:
            token = await self.login()
            self.ws = await self._session.ws_connect(
                f"wss://{self.host}:{self.wss_port}/?token={token}",
                ssl=self._ssl(), heartbeat=WS_HEARTBEAT_S, compress=0,
            )
        except BaseException:
            await self._session.close()
            raise
        self._reader = asyncio.create_task(self._read_loop())
        return self

    async def __aexit__(self, *exc):
        if self._reader: self._reader.cancel()
        if self.ws and not self.ws.closed: await self.ws.close()
        if self._session: await self._session.close()

    async def _read_loop(self):
        assert self.ws
        async for msg in self.ws:
            if msg.type != aiohttp.WSMsgType.TEXT:
                continue
            try:
                frame = json.loads(msg.data)
            except json.JSONDecodeError:
                continue
            self.capture("in", frame)
            if frame == {"ping": True} or (isinstance(frame, dict) and frame.get("ping") is True):
                await self.ws.send_json({"pong": True}); continue
            ref = frame.get("refId") if isinstance(frame, dict) else None
            fut = self._waiters.pop(ref, None) if ref is not None else None
            if fut and not fut.done():
                fut.set_result(frame)
            else:
                self.on_unsolicited(frame)   # TODO(capture): does the grinder ever push on its own?
        # socket closed: fail all waiters so callers see it
        for fut in self._waiters.values():
            if not fut.done(): fut.set_exception(GrinderError(f"grinder closed the WSS connection (code={self.ws.close_code})"))
        self._waiters.clear()

    async def request(self, type_: str, data: dict | None = None, timeout: float = 8.0) -> dict:
        assert self.ws
        self._msg_id += 1
        mid = self._msg_id
        frame: dict[str, Any] = {"type": type_, "msgId": mid}
        if data is not None:
            frame["data"] = data
        fut = asyncio.get_running_loop().create_future()
        self._waiters[mid] = fut
        self.capture("out", frame)
        await self.ws.send_json(frame)
        try:
            return await asyncio.wait_for(fut, timeout)
        finally:
            self._waiters.pop(mid, None)

    async def action(self, data: dict, timeout: float = 8.0) -> dict:
        """GrinderAction envelope. CONFIRMED shape: {"type":"GrinderAction","msgId":n,"data":{"actionType":...}}.
        Grind/stop actions are reported as development-gated on stock firmware (see docs/RESEARCH.md)."""
        return await self.request("GrinderAction", data, timeout)

# ───────────────────────────── grind detection ─────────────────────────────

# TODO(capture): replace with the real vocabulary after `capture` while you grind a few doses on the front panel.
# Only "Idle" has been seen anywhere (a unit-test fixture in ressl/mahlkoenig-e64-ws), so treat the rest as a guess.
IDLE_STATES = {"idle"}
UNKNOWN_STATES = {"", "unknown", "none"}

@dataclass
class Sample:
    ts: int
    state: str | None
    load_cell_g: float | None      # grindCurrentWeightGr (HYPOTHESIS: live load-cell / ground weight in grams)
    dd_dum: int | None             # ddValueDum, 0.1 um (CONFIRMED field)
    motor_temp_c: float | None     # ntc1TempDegC (name seen in HA integration tests; meaning unverified)

def sample_from_state(frame: dict, ts: int | None = None) -> Sample:
    d = frame.get("data") if isinstance(frame.get("data"), dict) else frame
    num = lambda k: d.get(k) if isinstance(d.get(k), (int, float)) and not isinstance(d.get(k), bool) else None
    st = d.get("grindState")
    return Sample(ts or now_ms(), str(st) if st is not None else None, num("grindCurrentWeightGr"), num("ddValueDum"), num("ntc1TempDegC"))

@dataclass
class GrindDetector:
    """Turns a stream of polled states into start/end events. Pure: no I/O, so it unit-tests offline.

    Primary signal: grindState leaving 'idle' and coming back (TODO(capture): confirm names).
    Fallback if grindState is absent: small steady load-cell rises (see rise_step_g / jump_g).
    """
    min_grind_ms: int = 1500
    rise_step_g: float = 0.3      # min weight gain between two polls that counts as 'coffee is falling'
    jump_g: float = 30.0          # bigger steps are a portafilter being placed/removed, not grinding
    settle_ms: int = 2500
    serial_tail: str = "e64"
    _active: bool = False
    _start: int = 0
    _peak_g: float = 0.0
    _last_rise_ts: int = 0
    _last: Sample | None = None
    _first_dd: int | None = None

    def feed(self, s: Sample) -> list[dict]:
        out: list[dict] = []
        active_by_state = None
        if s.state is not None and s.state.lower() not in UNKNOWN_STATES:
            active_by_state = s.state.lower() not in IDLE_STATES
        if active_by_state is None and s.load_cell_g is not None and self._last is not None and self._last.load_cell_g is not None:
            # Fallback (HYPOTHESIS about the load cell): ground coffee adds a few grams per second; inserting or
            # removing a portafilter is a jump of hundreds of grams. Small steady rises = grinding.
            delta = s.load_cell_g - self._last.load_cell_g
            if self.rise_step_g <= delta < self.jump_g:
                self._last_rise_ts = s.ts
            active_by_state = (s.ts - self._last_rise_ts) < self.settle_ms and self._last_rise_ts > 0 and abs(delta) < self.jump_g
        elif active_by_state is None:
            self._last = s
            return out
        if active_by_state is None:
            self._last = s
            return out

        if active_by_state and not self._active:
            self._active, self._start, self._peak_g, self._first_dd = True, s.ts, 0.0, s.dd_dum
            out.append({"t": "grind_started", "ts": s.ts})
        if self._active and s.load_cell_g is not None:
            self._peak_g = max(self._peak_g, s.load_cell_g)
        if self._active and not active_by_state:
            self._active = False
            dur = s.ts - self._start
            if dur >= self.min_grind_ms:
                out.append({"t": "grind_ended", "grind": {
                    "id": f"local-{self._start}-{self.serial_tail}",
                    "source": "local-wss",
                    "startedAt": self._start, "endedAt": s.ts, "grindMs": dur,
                    # HYPOTHESIS: peak load-cell reading during the grind is the dose. The Sync-cloud record is authoritative.
                    "doseMg": round(self._peak_g * 1000) if self._peak_g > 0 else None,
                    "ddDum": s.dd_dum if s.dd_dum is not None else self._first_dd,
                    "motorTempC": s.motor_temp_c,
                    # TODO(capture): recipeIndex / portafilterId if the state or config exposes them.
                }})
        self._last = s
        return out

    @property
    def grinding(self) -> bool:
        return self._active

def session_should_refresh(started: float, now: float, limit: float = TOKEN_REFRESH_S) -> bool:
    return now - started >= limit

# ───────────────────────────── uplink to the Worker ─────────────────────────────

@dataclass
class Shared:
    last: Sample | None = None
    last_state_label: str = "unknown"
    fast_until: float = 0.0
    grinder: GrinderClient | None = None
    outbox_path: Path = Path("outbox.jsonl")
    uplink: aiohttp.ClientWebSocketResponse | None = None
    pending_watchdog: asyncio.Task | None = None

def classify(s: Sample | None) -> str:
    if s is None or s.state is None: return "unknown"
    st = s.state.lower()
    if st in UNKNOWN_STATES: return "unknown"
    return "idle" if st in IDLE_STATES else "grinding"

def outbox_append(sh: Shared, grind: dict):
    sh.outbox_path.parent.mkdir(parents=True, exist_ok=True)
    with sh.outbox_path.open("a") as f:
        f.write(json.dumps(grind) + "\n")

def outbox_replay(sh: Shared) -> list[dict]:
    if not sh.outbox_path.exists(): return []
    cutoff = now_ms() - 7 * 86_400_000
    keep = []
    for line in sh.outbox_path.read_text().splitlines():
        try:
            g = json.loads(line)
            if g.get("endedAt", 0) >= cutoff: keep.append(g)
        except json.JSONDecodeError:
            pass
    sh.outbox_path.write_text("".join(json.dumps(g) + "\n" for g in keep))
    return keep   # the Worker is idempotent on grind.id, so replaying everything is safe

async def send_up(sh: Shared, msg: dict):
    if sh.uplink is not None and not sh.uplink.closed:
        try: await sh.uplink.send_str(json.dumps(msg))
        except Exception as e: log.warning("uplink send failed: %s", safe_err(e))

def uplink_headers(cid: str, secret: str) -> dict[str, str]:
    """Access service token headers. There is no second shared secret."""
    if not cid or not secret:
        return {}
    return {"CF-Access-Client-Id": cid, "CF-Access-Client-Secret": secret}

async def uplink_loop(sh: Shared, url: str, cid: str, secret: str, enable_remote: bool, start_action: dict | None):
    headers = uplink_headers(cid, secret)
    backoff = 1
    while True:
        try:
            async with aiohttp.ClientSession() as session:
                async with session.ws_connect(url, headers=headers, heartbeat=25) as ws:
                    sh.uplink = ws; backoff = 1
                    mode = "remote-start-enabled" if enable_remote else "read-only"
                    await ws.send_str(json.dumps({"t": "hello", "version": VERSION, "mode": mode}))
                    for g in outbox_replay(sh):
                        await ws.send_str(json.dumps({"t": "grind", "grind": g}))
                    async for m in ws:
                        if m.type != aiohttp.WSMsgType.TEXT: continue
                        try: cmd = json.loads(m.data)
                        except json.JSONDecodeError: continue
                        if cmd.get("t") == "fast_state":
                            sh.fast_until = time.time() + float(cmd.get("seconds", 30))
                        elif cmd.get("t") == "cmd":
                            asyncio.create_task(handle_cmd(sh, cmd, enable_remote, start_action))
        except Exception as e:
            log.warning("uplink down (%s); retry in %ss", safe_err(e), backoff)
        sh.uplink = None
        await asyncio.sleep(backoff); backoff = min(backoff * 2, 60)

# ───────────────────────────── remote commands (defence in depth, bridge side) ─────────────────────────────

async def handle_cmd(sh: Shared, cmd: dict, enable_remote: bool, start_action: dict | None):
    cid = cmd.get("id", "?")
    async def reply(ok: bool, reason: str | None = None, dry: bool | None = None):
        await send_up(sh, {"t": "cmd_result", "id": cid, "ok": ok, **({"reason": reason} if reason else {}), **({"dryRun": dry} if dry is not None else {})})

    if now_ms() > int(cmd.get("expiresAt", 0)):
        return await reply(False, "command expired before the bridge saw it")
    g = sh.grinder
    if g is None or g.ws is None or g.ws.closed:
        return await reply(False, "bridge has no live grinder connection")

    if cmd.get("action") == "stop":
        if not enable_remote:
            return await reply(False, "remote commands are off on the bridge")
        try:
            r = await g.action({"actionType": "Stop"})   # CONFIRMED name via firmware analysis; may be gated like the other actions
            return await reply(bool((r.get("data") or {}).get("success", False)), None if (r.get("data") or {}).get("success") else "grinder refused Stop")
        except Exception as e:
            return await reply(False, f"stop failed: {safe_err(e)}")

    if cmd.get("action") != "start":
        return await reply(False, "unknown action")
    if not enable_remote:
        return await reply(False, "ENABLE_REMOTE_START=0 on the bridge")

    # Re-check locally with the freshest state. Never trust the cloud's view of the grinder.
    s = sh.last
    if s is None or now_ms() - s.ts > 3_000: return await reply(False, "local grinder state is stale")
    if classify(s) != "idle": return await reply(False, f"grinder is {classify(s)}")
    if cmd.get("requirePortafilterWeight"):
        if s.load_cell_g is None or s.load_cell_g < float(cmd.get("minPortafilterG", 250)):
            return await reply(False, "no portafilter weight on the load cell")

    if cmd.get("mode") == "dry-run":
        log.info("DRY RUN: would send start action now (cmd %s)", cid)
        return await reply(True, dry=True)
    if not start_action:
        return await reply(False, "START_ACTION_DATA is not configured (payload for a grind-start action is UNCONFIRMED)")

    max_s = float(cmd.get("maxGrindS", 25))
    try:
        r = await g.action(start_action)
    except Exception as e:
        # On stock firmware the grinder is reported to simply close the socket on gated actions.
        return await reply(False, f"grinder rejected or dropped the action ({safe_err(e)})")
    ok = bool((r.get("data") or {}).get("success", False))
    if ok:
        # Hard watchdog: whatever the recipe says, Stop after max_s. Stop is also sent if we lose the uplink.
        async def watchdog():
            await asyncio.sleep(max_s)
            try: await g.action({"actionType": "Stop"})
            except Exception as e: log.error("WATCHDOG STOP FAILED: %s", safe_err(e))
        if sh.pending_watchdog: sh.pending_watchdog.cancel()
        sh.pending_watchdog = asyncio.create_task(watchdog())
    await reply(ok, None if ok else "grinder answered success=false")

# ───────────────────────────── main loops ─────────────────────────────

async def publish_sample(sh: Shared, s: Sample):
    label = classify(s)
    await send_up(sh, {"t": "state", "ts": s.ts, "state": label,
                       **({"loadCellG": s.load_cell_g} if s.load_cell_g is not None else {}),
                       **({"ddDum": s.dd_dum} if s.dd_dum is not None else {}),
                       **({"motorTempC": s.motor_temp_c} if s.motor_temp_c is not None else {})})

async def grinder_loop(sh: Shared, cfg: dict, on_grind: Callable[[dict], Any]):
    """Hold the grinder socket open. Poll RequestDriverState every poll_interval_s.

    The socket stays up so a pushed frame can be logged, but no confirmed client
    has seen the grinder push grind events. A 15-minute state poll does not
    count coffees: a grind is over before the next sample.
    """
    det = GrinderDetectorFactory(cfg)
    backoff = 1
    next_poll = 0.0
    while True:
        refreshed = False
        try:
            async with GrinderClient(cfg["host"], cfg["password"], cfg["role"], cfg["wss_port"], cfg["cert"], rest_port=cfg["rest_port"]) as g:
                sh.grinder = g
                backoff = 1
                started = time.monotonic()
                log.info("connected to grinder %s; RequestDriverState every %ss", cfg["host"], cfg["poll_interval_s"])

                def on_push(frame: dict):
                    # Unsolicited grind events are not confirmed. Record the frame
                    # only when it already looks like driver state; do not invent a count.
                    if not isinstance(frame, dict):
                        return
                    sample = sample_from_state(frame)
                    if sample.state is None and sample.dd_dum is None and sample.load_cell_g is None:
                        return
                    log.info("unsolicited grinder frame (pushes are not a confirmed grind signal)")
                    asyncio.create_task(consume_sample(sh, det, sample, on_grind))

                g.on_unsolicited = on_push
                while g.ws is not None and not g.ws.closed:
                    now = time.monotonic()
                    if session_should_refresh(started, now):
                        log.info("re-login before grinder token expiry")
                        refreshed = True
                        break
                    if now >= next_poll:
                        frame = await g.request("RequestDriverState")
                        sample = sample_from_state(frame)
                        await consume_sample(sh, det, sample, on_grind)
                        next_poll = time.monotonic() + cfg["poll_interval_s"]
                    await asyncio.sleep(min(5.0, max(0.5, next_poll - time.monotonic())))
        except Exception as e:
            log.warning("grinder link down (%s); retry in %ss", safe_err(e), backoff)
            sh.grinder = None
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 30)
            continue
        sh.grinder = None
        if refreshed:
            continue
        await asyncio.sleep(backoff)
        backoff = min(backoff * 2, 30)

async def consume_sample(sh: Shared, det: GrindDetector, s: Sample, on_grind: Callable[[dict], Any]):
    sh.last = s
    for ev in det.feed(s):
        if ev["t"] == "grind_ended":
            await on_grind(ev["grind"])
    await publish_sample(sh, s)

def GrinderDetectorFactory(cfg: dict) -> GrindDetector:
    return GrindDetector(serial_tail=hashlib.sha1(cfg["host"].encode()).hexdigest()[:4])

def load_cfg() -> dict:
    return {
        "host": env("GRINDER_HOST"), "role": env("GRINDER_ROLE", "Owner"),
        "password": read_secret_file(env("GRINDER_PASSWORD_FILE")),
        "wss_port": int(env("GRINDER_WSS_PORT", "9997")), "rest_port": int(env("GRINDER_REST_PORT", "443")), "cert": env("GRINDER_CERT_SHA256"),
        "poll_interval_s": float(env("POLL_INTERVAL_S", "0")),
    }

# ───────────────────────────── subcommands ─────────────────────────────

async def cmd_pin(cfg):
    pem = ssl.get_server_certificate((cfg["host"], cfg["wss_port"]))
    der = ssl.PEM_cert_to_DER_cert(pem)
    print("GRINDER_CERT_SHA256=" + hashlib.sha256(der).hexdigest())
    print("Verify it matches what your browser shows for https://%s before trusting it." % cfg["host"])

async def cmd_probe(cfg, listen: int):
    """READ-ONLY. Login, run the three reads that community code confirms, print redacted results."""
    async with GrinderClient(cfg["host"], cfg["password"], cfg["role"], cfg["wss_port"], cfg["cert"], rest_port=cfg["rest_port"]) as g:
        g.on_unsolicited = lambda m: print("UNSOLICITED:", json.dumps(redact(m)))
        for t in ("RequestDriverState", "RequestNachineInfo", "RequestDriverConfig"):
            try:
                print(f"--- {t}"); print(json.dumps(redact(await g.request(t)), indent=2))
            except Exception as e:
                print(f"{t} failed: {safe_err(e)}")
        if listen:
            print(f"--- listening {listen}s for unsolicited frames. Grind a dose on the front panel now.")
            await asyncio.sleep(listen)

async def cmd_capture(cfg, minutes: float, poll: bool):
    """Log every frame (redacted) to captures/<ts>.jsonl. Do a few grinds by hand while it runs."""
    out = Path("captures"); out.mkdir(exist_ok=True)
    path = out / f"capture-{time.strftime('%Y%m%d-%H%M%S')}.jsonl"
    f = path.open("a")
    def cap(direction: str, frame: Any):
        f.write(json.dumps({"ts": now_ms(), "dir": direction, "frame": redact(frame)}) + "\n"); f.flush()
    async with GrinderClient(cfg["host"], cfg["password"], cfg["role"], cfg["wss_port"], cfg["cert"], rest_port=cfg["rest_port"], capture=cap) as g:
        end = time.time() + minutes * 60
        print(f"capturing to {path} for {minutes} min (poll={'on' if poll else 'off, pure listen'})")
        while time.time() < end:
            if poll: await g.request("RequestDriverState")
            await asyncio.sleep(1.0)
    print("done:", path)

def stamp_hopper(grind: dict) -> dict:
    """One hopper. HOPPER_DECAF=1 marks the dose decaf; 0 marks it regular; unset leaves it to the Worker."""
    flag = env("HOPPER_DECAF")
    if flag == "1":
        return {**grind, "decaf": True}
    if flag == "0":
        return {**grind, "decaf": False}
    return grind

async def idle_off():
    log.info("local polling is off and remote start is off. Coffees come from the Worker Sync cron.")
    while True:
        await asyncio.sleep(3600)

async def cmd_run(cfg):
    if cfg["poll_interval_s"] <= 0 and env("ENABLE_REMOTE_START", "0") != "1":
        await idle_off()
        return
    for k in ("host", "password"):
        if not cfg[k]: sys.exit(f"missing config: {k}")
    url = env("WORKER_WSS_URL")
    cid, secret = env("CF_ACCESS_CLIENT_ID"), env("CF_ACCESS_CLIENT_SECRET")
    if not url:
        sys.exit("missing WORKER_WSS_URL (see .env.example)")
    if not uplink_headers(cid, secret):
        sys.exit("set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET")
    enable = env("ENABLE_REMOTE_START", "0") == "1"
    raw_action = env("START_ACTION_DATA")
    action = json.loads(raw_action) if enable and raw_action else None
    if enable and not action:
        log.warning("ENABLE_REMOTE_START=1 but START_ACTION_DATA is empty; start commands stay refused")
    sh = Shared(outbox_path=Path(env("OUTBOX", "outbox.jsonl")))
    async def on_grind(g: dict):
        stamped = stamp_hopper(g)
        outbox_append(sh, stamped)
        await send_up(sh, {"t": "grind", "grind": stamped})
        log.info("grind recorded %s", stamped["id"])
    await asyncio.gather(
        grinder_loop(sh, cfg, on_grind),
        uplink_loop(sh, url, cid, secret, enable, action),
    )

def cmd_selftest():
    """Synthetic sequence (NOT real grinder output) to prove the detector's plumbing."""
    det, t, evs = GrindDetector(), 1_700_000_000_000, []
    seq = [("Idle", 0.0)] * 3 + [("Grinding", w) for w in (0.5, 4, 9, 14, 18.2)] + [("Idle", 18.2)] * 3
    for i, (st, w) in enumerate(seq):
        evs += det.feed(Sample(t + i * 1000, st, w, 950, 34.2))
    ended = [e for e in evs if e["t"] == "grind_ended"]
    assert len(ended) == 1 and ended[0]["grind"]["doseMg"] == 18200, ended
    print("selftest ok:", json.dumps(ended[0]["grind"]))

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = ap.add_subparsers(dest="cmd", required=True)
    sp.add_parser("pin"); sp.add_parser("run"); sp.add_parser("selftest")
    p = sp.add_parser("probe"); p.add_argument("--listen", type=int, default=0)
    c = sp.add_parser("capture"); c.add_argument("--minutes", type=float, default=5); c.add_argument("--no-poll", action="store_true")
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if a.cmd == "selftest": return cmd_selftest()
    cfg = load_cfg()
    if a.cmd == "run" and cfg["poll_interval_s"] <= 0 and env("ENABLE_REMOTE_START", "0") != "1":
        return asyncio.run(idle_off())
    if not cfg["host"]: sys.exit("set GRINDER_HOST (see .env.example)")
    if a.cmd == "pin": return asyncio.run(cmd_pin(cfg))
    if a.cmd == "probe": return asyncio.run(cmd_probe(cfg, a.listen))
    if a.cmd == "capture": return asyncio.run(cmd_capture(cfg, a.minutes, not a.no_poll))
    if a.cmd == "run": return asyncio.run(cmd_run(cfg))

if __name__ == "__main__":
    main()
