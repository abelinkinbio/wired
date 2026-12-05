import sys, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent.parent))
from e64_bridge import (
    TOKEN_REFRESH_S, GrindDetector, PollCadence, Sample, classify, load_cfg, redact,
    safe_err, sample_from_state, session_should_refresh, stamp_hopper, uplink_headers,
)

T0 = 1_700_000_000_000
# NOTE: every sequence below is SYNTHETIC. Real state names/values are unconfirmed (TODO(capture)).

def run(seq, **kw):
    det, out = GrindDetector(**kw), []
    for i, (st, w) in enumerate(seq):
        out += det.feed(Sample(T0 + i * 1000, st, w, 950, 33.0))
    return out

class DetectorTests(unittest.TestCase):
    def test_one_grind(self):
        ev = run([("Idle", 0)] * 2 + [("Grinding", w) for w in (1, 6, 12, 18)] + [("Idle", 18)] * 2)
        ended = [e for e in ev if e["t"] == "grind_ended"]
        self.assertEqual(len(ended), 1)
        self.assertEqual(ended[0]["grind"]["doseMg"], 18000)
        self.assertEqual(ended[0]["grind"]["source"], "local-wss")

    def test_blip_shorter_than_min_is_ignored(self):
        ev = run([("Idle", 0), ("Grinding", 0.3), ("Idle", 0.3)], min_grind_ms=1500)
        self.assertFalse([e for e in ev if e["t"] == "grind_ended"])

    def test_two_grinds_get_distinct_ids(self):
        seq = [("Idle", 0)] + [("Grinding", 5)] * 3 + [("Idle", 5)] * 2 + [("Grinding", 9)] * 3 + [("Idle", 9)]
        ids = [e["grind"]["id"] for e in run(seq) if e["t"] == "grind_ended"]
        self.assertEqual(len(ids), 2); self.assertEqual(len(set(ids)), 2)

    def test_unknown_state_never_fires(self):
        self.assertFalse(run([(None, None)] * 10))

    def test_weight_fallback_when_no_state(self):
        seq = [(None, 0.0)] * 2 + [(None, w) for w in (2, 6, 11, 17)] + [(None, 17.0)] * 6
        self.assertTrue([e for e in run(seq) if e["t"] == "grind_ended"])

class PollCadenceTests(unittest.TestCase):
    def test_idle_stays_slow(self):
        c = PollCadence()
        self.assertEqual(c.delay_after(False, 0), 15)
        self.assertEqual(c.delay_after(False, 100), 15)

    def test_grind_is_fast_until_idle(self):
        c = PollCadence()
        self.assertEqual(c.delay_after(False, 0), 15)
        self.assertEqual(c.delay_after(True, 10), 1)
        self.assertEqual(c.delay_after(True, 20), 1)
        self.assertEqual(c.delay_after(False, 25), 15)
        self.assertEqual(c.delay_after(False, 40), 15)

    def test_fast_window_caps_then_a_new_grind_is_fast_again(self):
        c = PollCadence()
        self.assertEqual(c.delay_after(True, 0), 1)
        self.assertEqual(c.delay_after(True, 59), 1)
        self.assertEqual(c.delay_after(True, 60), 15)
        self.assertEqual(c.delay_after(True, 90), 15)
        self.assertEqual(c.delay_after(False, 100), 15)
        self.assertEqual(c.delay_after(True, 110), 1)

    def test_intervals_come_from_the_caller(self):
        c = PollCadence(idle_s=30, active_s=0.5, active_max_s=10)
        self.assertEqual(c.delay_after(False, 0), 30)
        self.assertEqual(c.delay_after(True, 1), 0.5)
        self.assertEqual(c.delay_after(True, 11), 30)

    def test_env_defaults_and_overrides(self):
        import os
        keys = ["POLL_IDLE_S", "POLL_ACTIVE_S", "POLL_ACTIVE_MAX_S", "GRINDER_PASSWORD_FILE"]
        saved = {k: os.environ.get(k) for k in keys}
        try:
            for k in keys:
                os.environ.pop(k, None)
            cfg = load_cfg()
            self.assertEqual((cfg["poll_idle_s"], cfg["poll_active_s"], cfg["poll_active_max_s"]), (15.0, 1.0, 60.0))
            os.environ["POLL_IDLE_S"] = "20"
            os.environ["POLL_ACTIVE_S"] = "2"
            os.environ["POLL_ACTIVE_MAX_S"] = "45"
            cfg = load_cfg()
            self.assertEqual((cfg["poll_idle_s"], cfg["poll_active_s"], cfg["poll_active_max_s"]), (20.0, 2.0, 45.0))
        finally:
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_token_refresh_is_before_the_known_expiry(self):
        self.assertGreaterEqual(TOKEN_REFRESH_S, 60)
        self.assertLess(TOKEN_REFRESH_S, 600)
        self.assertFalse(session_should_refresh(0, TOKEN_REFRESH_S - 1))
        self.assertTrue(session_should_refresh(0, TOKEN_REFRESH_S))

    def test_uplink_is_the_access_service_token_only(self):
        headers = uplink_headers("cid.access", "secret-value")
        self.assertEqual(set(headers), {"CF-Access-Client-Id", "CF-Access-Client-Secret"})
        self.assertEqual(headers["CF-Access-Client-Id"], "cid.access")
        self.assertEqual(uplink_headers("", "secret-value"), {})
        self.assertEqual(uplink_headers("cid.access", ""), {})

class HelperTests(unittest.TestCase):
    def test_safe_err_strips_session_token(self):
        text = safe_err(RuntimeError("wss://grinder/?token=sekret&x=1 boom"))
        self.assertNotIn("sekret", text)
        self.assertIn("token=<redacted>", text)

    def test_stamp_hopper(self):
        import os
        os.environ["HOPPER_DECAF"] = "1"
        try:
            self.assertEqual(stamp_hopper({"id": "a"})["decaf"], True)
        finally:
            os.environ["HOPPER_DECAF"] = "0"
    def test_redact(self):
        r = redact({"serial": "ABC", "fw": "V01.16", "net": {"ssid": "home", "ip": "1.2.3.4"}})
        self.assertEqual(r["serial"], "<redacted>"); self.assertEqual(r["fw"], "V01.16"); self.assertEqual(r["net"]["ssid"], "<redacted>")

    def test_sample_parsing_matches_fixture_shape(self):
        # shape taken from ressl/mahlkoenig-e64-ws tests (a mock, not captured output)
        s = sample_from_state({"type": "RequestDriverStateResult", "refId": 1,
                               "data": {"ddValueDum": 951, "ntc1TempDegC": 34.25, "grindCurrentWeightGr": 0.2, "grindState": "Idle"}})
        self.assertEqual((s.dd_dum, s.motor_temp_c, s.load_cell_g, classify(s)), (951, 34.25, 0.2, "idle"))

if __name__ == "__main__":
    unittest.main()
