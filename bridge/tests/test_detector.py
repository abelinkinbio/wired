import sys, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent.parent))
from e64_bridge import GrindDetector, Sample, redact, sample_from_state, classify, safe_err, stamp_hopper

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
