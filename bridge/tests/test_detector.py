import sys, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent.parent))
from e64_bridge import (
    TOKEN_REFRESH_S, GrindDetector, Sample, classify, load_cfg, redact,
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

class PollIntervalTests(unittest.TestCase):
    def test_default_is_fifteen_minutes(self):
        import os
        saved = os.environ.get("POLL_INTERVAL_S")
        try:
            os.environ.pop("POLL_INTERVAL_S", None)
            self.assertEqual(load_cfg()["poll_interval_s"], 900.0)
            os.environ["POLL_INTERVAL_S"] = "1200"
            self.assertEqual(load_cfg()["poll_interval_s"], 1200.0)
        finally:
            if saved is None:
                os.environ.pop("POLL_INTERVAL_S", None)
            else:
                os.environ["POLL_INTERVAL_S"] = saved

    def test_idle_samples_fifteen_minutes_apart_record_no_coffee(self):
        """A grind lasts seconds. Two idle samples a poll apart are not a coffee."""
        det = GrindDetector()
        gap = 900_000
        ev = []
        ev += det.feed(Sample(T0, "Idle", 0.0, 950, 33.0))
        ev += det.feed(Sample(T0 + gap, "Idle", 0.0, 950, 33.0))
        self.assertFalse(ev)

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
