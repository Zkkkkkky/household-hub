"""Run in the HA container with ECOVACS Live View installed.

Use a generated test pattern, in-memory signaling and a local WebRTC peer.
Neither HA storage nor a real ECOVACS service is used.
"""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription, VideoStreamTrack
from aiortc.sdp import candidate_from_sdp
from custom_components.ecovacs_live import live_view, signaling


class Response:
    status = 200

    def __init__(self, data):
        self.data = json.dumps(data)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass

    async def read(self):
        return self.data.encode()

    async def text(self):
        return self.data


class Cloud:
    def __init__(self):
        self.calls = []

    def get(self, url, *, params, **kwargs):
        if url.endswith("/start_watch/v2"):
            self.calls.append("start")
            return Response({
                "ret": "ok", "session": "test-watch", "region": "cn-north-1",
                "channel": "fake", "client_id": "local",
                "credentials": dict(AccessKeyId="test", SecretAccessKey="test", SessionToken="test"),
            })
        assert url.endswith("/end_watch") and params["sid"] == "test-watch"
        assert not {"auth", "pwd", "did"}.intersection(params)
        self.calls.append("end")
        return Response({"ret": "ok"})

    def post(self, url, **kwargs):
        assert url == "https://mock.invalid/api/iot/endpoint/control"
        self.calls.append("ping")
        return Response({"body": {"code": 0}})


class LocalSignaling:
    def __init__(self, remote, profile):
        self.remote = remote
        self.profile = profile
        self.messages = asyncio.Queue()
        self.offers = 0

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.messages.get()

    async def close(self):
        pass

    async def send(self, raw):
        message = json.loads(raw)
        assert len(message["messagePayload"]) <= 10000
        data = json.loads(live_view._decode(message["messagePayload"]))
        if message["action"] == "SDP_OFFER":
            self.offers += 1
            if self.profile == "silent":
                return
            if self.profile == "reject":
                self.messages.put_nowait(json.dumps({
                    "messageType": "STATUS_RESPONSE",
                    "statusResponse": {"statusCode": "403", "description": "private"},
                }))
                return
            await self.remote.setRemoteDescription(RTCSessionDescription(**data))
            await self.remote.setLocalDescription(await self.remote.createAnswer())
            answer = {"sdp": self.remote.localDescription.sdp, "type": "answer"}
            self.messages.put_nowait(json.dumps({
                "messageType": "SDP_ANSWER",
                "messagePayload": live_view._encode(json.dumps(answer)),
            }))
        elif self.remote.remoteDescription:
            ice = candidate_from_sdp(data["candidate"].removeprefix("candidate:"))
            ice.sdpMid = data["sdpMid"]
            ice.sdpMLineIndex = data["sdpMLineIndex"]
            await self.remote.addIceCandidate(ice)


async def simulate(profile, model="DEEBOT X1 OMNI"):
    remote = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    remote.addTransceiver("audio", direction="recvonly")
    track = remote.addTransceiver(VideoStreamTrack(), direction="sendonly")
    codecs = live_view.RTCRtpSender.getCapabilities("video").codecs
    if profile not in ("reject", "silent", "no_frame"):
        selected = [codec for codec in codecs if codec.parameters.get("profile-level-id", codec.mimeType) == profile]
        assert len(selected) == 1
        track.setCodecPreferences(selected)
    socket = LocalSignaling(remote, profile)
    robot = {
        "did": "simulator", "model": model, "resource": "fake",
        "service": {"mqs": "mock.invalid"}, "class": "test",
    }
    http = Cloud()
    hass = SimpleNamespace(data={}, async_add_executor_job=asyncio.to_thread)
    manager = live_view.LiveViewManager(
        hass, aiohttp_session=http, rest_config=SimpleNamespace(portal_url="https://mock.invalid"),
        credentials=SimpleNamespace(user_id="test", token="mock"), login_client_id="mock",
        country="CN", pin="test",
    )
    hass.data["ecovacs_live"] = {"entry": {"devices": [robot], "manager": manager}}
    async def timed_wait(live, timeout, *, answer_timeout):
        if profile in ("silent", "no_frame"):
            return await signaling.wait_for_frame(live, 0.5, answer_timeout=0.2)
        return await signaling.wait_for_frame(live, timeout, answer_timeout=answer_timeout)

    if profile == "no_frame":
        track.sender.replaceTrack(None)
    with (
        patch.object(live_view, "_describe_channel", AsyncMock(return_value="fake")),
        patch.object(live_view, "_endpoints", AsyncMock(return_value=("wss://mock.invalid", "https://mock.invalid"))),
        patch.object(live_view, "_ice_servers", AsyncMock(return_value=[])),
        patch.object(live_view.websockets, "connect", AsyncMock(return_value=socket)),
        patch.object(live_view, "ready_for_offer", AsyncMock(wraps=signaling.ready_for_offer)
                     if profile == "silent" else AsyncMock(return_value=True)) as ready,
        patch.object(live_view, "wait_for_frame", wraps=timed_wait) as wait,
    ):
        try:
            success = await asyncio.wait_for(manager.start(robot), 6)
            assert ready.await_count == int(model == "DEEBOT X1 OMNI")
            assert wait.await_args.kwargs["answer_timeout"] == (12 if model == "DEEBOT X1 OMNI" else None)
            if profile == "reject":
                assert not success and manager.errors["simulator"] == "kvs_status=403"
            elif profile in ("silent", "no_frame"):
                assert not success and manager.status["simulator"] == "timeout_waiting_video"
                assert manager.frames["simulator"] == 0 and not manager.sessions
                state = "have-local-offer" if profile == "silent" else "stable"
                assert manager.errors["simulator"].startswith(f"signaling={state} ")
            else:
                assert success and manager.get_latest_image("simulator").startswith(b"\xff\xd8")
        finally:
            await manager.stop(robot)
            await manager.stop_all()
            await remote.close()
    assert http.calls == ["start", "ping", "end"] and socket.offers == 1
    assert not manager.sessions and manager.get_latest_image("simulator") is None
    print(model, profile, "OK")


async def main():
    for profile in ["42001f", "42e01f", "video/VP8", "reject", "silent", "no_frame"]:
        await simulate(profile)
    await simulate("42e01f", "Control")


if __name__ == "__main__":
    asyncio.run(main())
