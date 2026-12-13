"""Apply trickled ECOVACS candidates, including those received before SDP."""

import json

from aiortc.sdp import candidate_from_sdp


class RemoteIce:
    """A fresh queue for a single WebRTC negotiation."""

    def __init__(self):
        self.pending = []
        self.added = 0

    async def receive(self, pc, payload):
        try:
            data = json.loads(payload)
            raw = data.get("candidate") if isinstance(data, dict) else None
            if not isinstance(raw, str) or not raw or len(raw) > 4096:
                return
            candidate = candidate_from_sdp(raw.removeprefix("a=").removeprefix("candidate:"))
            mid = data.get("sdpMid")
            index = data.get("sdpMLineIndex")
            if isinstance(mid, (str, int)) and str(mid):
                candidate.sdpMid = str(mid)
            if str(index).isdigit():
                candidate.sdpMLineIndex = int(index)
            elif candidate.sdpMid is None:
                # The first (audio) m-line is the transport for the bundled offer.
                candidate.sdpMLineIndex = 0
        except (ValueError, TypeError, IndexError, AssertionError):
            return
        if len(self.pending) < 64:
            self.pending.append(candidate)
        if pc.remoteDescription is not None:
            await self.flush(pc)

    async def flush(self, pc):
        pending, self.pending = self.pending, []
        for candidate in pending:
            try:
                await pc.addIceCandidate(candidate)
            except (ValueError, TypeError):
                continue
            self.added += 1
