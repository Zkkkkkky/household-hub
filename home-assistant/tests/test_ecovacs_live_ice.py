"""Exercise trickle ICE ordering without a camera, network access or aiortc."""

import json
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch


def parse(candidate):
    if not candidate.startswith("1 "):
        raise ValueError
    return SimpleNamespace(sdpMid=None, sdpMLineIndex=None)


adapter = Path(__file__).resolve().parents[1] / "ecovacs-live"
with patch.object(sys, "path", [str(adapter), *sys.path]), patch.dict(sys.modules, {
    "aiortc.sdp": SimpleNamespace(candidate_from_sdp=parse),
}):
    from remote_ice import RemoteIce


class RemoteIceTests(IsolatedAsyncioTestCase):
    async def test_candidates_before_and_after_answer(self):
        pc = SimpleNamespace(remoteDescription=None, addIceCandidate=AsyncMock())
        ice = RemoteIce()
        candidate = "candidate:1 1 udp 100 192.0.2.1 5001 typ host"
        await ice.receive(pc, json.dumps({"candidate": candidate, "sdpMid": "0", "sdpMLineIndex": "0"}))
        pc.addIceCandidate.assert_not_awaited()
        pc.remoteDescription = object()
        await ice.flush(pc)
        await ice.flush(pc)
        pc.addIceCandidate.assert_awaited_once_with(SimpleNamespace(sdpMid="0", sdpMLineIndex=0))
        await ice.receive(pc, json.dumps({"candidate": "a=" + candidate, "sdpMid": "video"}))
        self.assertEqual(ice.added, 2)
        self.assertEqual(pc.addIceCandidate.await_args.args[0].sdpMid, "video")

    async def test_malformed_and_empty_candidates_are_ignored(self):
        pc = SimpleNamespace(remoteDescription=object(), addIceCandidate=AsyncMock())
        ice = RemoteIce()
        for payload in ["{", "null", "[]", "{}", '{"candidate":"bad"}', '{"candidate":""}']:
            await ice.receive(pc, payload)
        pc.addIceCandidate.assert_not_awaited()
