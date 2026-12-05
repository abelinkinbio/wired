import asyncio, sys, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent.parent)); sys.path.insert(0, str(Path(__file__).parent))
from e64_bridge import GrinderClient, GrinderError, GrindDetector, sample_from_state
import mock_grinder

class Transport(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self): self.runner, self.fp = await mock_grinder.serve(8443, 19997)
    async def asyncTearDown(self): await self.runner.cleanup()

    async def test_login_poll_detect_with_cert_pinning(self):
        mock_grinder.STATE["i"] = 0
        det, ended = GrindDetector(), []
        async with GrinderClient("127.0.0.1", "Secret123", wss_port=19997, cert_sha256=self.fp, rest_port=8443) as g:
            for i in range(11):   # real transport, synthetic clock: 1 s per poll
                frame = await g.request("RequestDriverState")
                ended += [e for e in det.feed(sample_from_state(frame, ts=1_700_000_000_000 + i * 1000)) if e["t"] == "grind_ended"]
        self.assertEqual(len(ended), 1); self.assertEqual(ended[0]["grind"]["doseMg"], 18100)

    async def test_wrong_pin_is_refused(self):
        with self.assertRaises(Exception):
            async with GrinderClient("127.0.0.1", "Secret123", wss_port=19997, cert_sha256="00" * 32, rest_port=8443):
                pass

    async def test_wrong_password(self):
        with self.assertRaises(GrinderError):
            async with GrinderClient("127.0.0.1", "nope", wss_port=19997, cert_sha256=self.fp, rest_port=8443):
                pass

if __name__ == "__main__":
    unittest.main()
