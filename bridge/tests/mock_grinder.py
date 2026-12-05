"""A MOCK grinder for exercising the bridge's transport code. It speaks only the message shapes that
community code documents (login -> Bearer header, ping/pong, RequestDriverState). It is not a capture."""
import asyncio, json, ssl, sys, subprocess, tempfile, hashlib
from aiohttp import web, WSMsgType

TOKEN = "mock-token"
STATE = {"i": 0}
SEQ = [("Idle", 0.2)] * 3 + [("Grinding", w) for w in (2, 7, 12, 18.1)] + [("Idle", 18.1)] * 3

async def login(req):
    body = await req.json()
    if body.get("password") != "Secret123": return web.json_response({"error": "Wrong password!"}, status=400)
    return web.json_response({"ok": True}, headers={"Authorization": f"Bearer {TOKEN}"})

async def ws(req):
    if req.query.get("token") != TOKEN: return web.Response(status=401)
    w = web.WebSocketResponse(); await w.prepare(req)
    async for m in w:
        if m.type == WSMsgType.TEXT:
            f = json.loads(m.data)
            if f.get("ping"): await w.send_json({"pong": True}); continue
            if f["type"] == "RequestDriverState":
                st, wt = SEQ[min(STATE["i"], len(SEQ) - 1)]; STATE["i"] += 1
                await w.send_json({"type": "RequestDriverStateResult", "refId": f["msgId"],
                                   "data": {"ddValueDum": 951, "ntc1TempDegC": 34.2, "grindCurrentWeightGr": wt, "grindState": st}})
            else:
                await w.send_json({"type": f["type"] + "Result", "refId": f["msgId"], "data": {"success": False}})
    return w

def make_cert():
    d = tempfile.mkdtemp()
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", f"{d}/k.pem", "-out", f"{d}/c.pem",
                    "-days", "1", "-subj", "/CN=mock-e64", "-addext", "subjectAltName=IP:127.0.0.1"], check=True, capture_output=True)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain(f"{d}/c.pem", f"{d}/k.pem")
    with open(f"{d}/c.pem") as cert_file:
        der = ssl.PEM_cert_to_DER_cert(cert_file.read())
    return ctx, hashlib.sha256(der).hexdigest()

async def serve(rest_port=8443, wss_port=9997):
    ctx, fp = make_cert()
    app = web.Application(); app.add_routes([web.post("/rest_api/login", login), web.get("/", ws)])
    runner = web.AppRunner(app); await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", rest_port, ssl_context=ctx).start()
    await web.TCPSite(runner, "127.0.0.1", wss_port, ssl_context=ctx).start()
    return runner, fp
