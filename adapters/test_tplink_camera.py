"""Offline RTSP adapter tests. Only the optional codec test needs PyAV."""

from contextlib import redirect_stderr
import io
import json
from pathlib import Path
import sys
from threading import Event
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

with patch.object(sys, "path", [str(Path(__file__).resolve().parent), *sys.path]):
    import tplink_camera as camera


REQUEST = {
    "op": "probe", "host": "192.168.1.200", "port": 554, "username": "admin",
    "password": "example@/%:?", "paths": ["/stream1&channel=1", "/stream1&channel=2"],
}
LIGHT = bytes([50, 180]) * 288
DARK = LIGHT[::-1]


def fake_av():
    av = MagicMock()
    av.error = SimpleNamespace(
        HTTPUnauthorizedError=PermissionError, HTTPForbiddenError=PermissionError,
        ExitError=TimeoutError, ContainerTimeoutError=TimeoutError,
    )
    return av


def source(codec, frames):
    source = MagicMock()
    container = source.__enter__.return_value
    container.streams.video[0].codec_context.name = codec
    container.decode.return_value = frames
    return source


class CameraTests(unittest.TestCase):
    def test_strict_target_and_escaped_credentials(self):
        self.assertEqual(camera.urls(REQUEST)[1],
                         "rtsp://admin:example%40%2F%25%3A%3F@192.168.1.200:554/stream1&channel=2")
        for fields in [
            *({"host": host} for host in ("127.0.0.1", "1.1.1.1", "169.254.1.2", "172.32.1.2", "camera.local",
                                           "10.0.0.1@host", "http://192.168.1.1", "10.0.0.1:1", 167772161)),
            {"port": True}, {"port": 65536}, {"password": "test\r\n"}, {"username": "user:password"},
            {"op": "stream"}, {"op": "discover"}, {"token": "unexpected"},
            *({"paths": ["/stream1", path]} for path in (
                "/stream1", "file:///example", "/stream1?url=...", "/stream1&channel=3", "/stream2\r\n")),
        ]:
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                camera.urls({**REQUEST, **fields})
        self.assertEqual(len(camera.urls({**REQUEST, "op": "stream", "paths": ["/stream2&channel=2"]})), 1)

    def test_parallel_decode_and_protocol_limits(self):
        av = fake_av()
        opened = Event()

        def frames(pixels):
            if pixels == DARK:
                opened.set()
            if opened.wait(1):
                for _ in range(2):
                    yield SimpleNamespace(is_corrupt=False, width=2560, height=1440, pixels=pixels)

        av.open.side_effect = [source("h264", frames(LIGHT)), source("hevc", frames(DARK))]
        with patch.object(camera, "thumbnail", lambda frame: frame.pixels):
            report = camera.probe(av, camera.urls(REQUEST))
        self.assertEqual(report, {
            "channels": [{"codec": codec, "width": 2560, "height": 1440, "frames": 2}
                         for codec in ("h264", "hevc")],
            "distinct": True,
        })
        for call in av.open.call_args_list:
            self.assertEqual(call.kwargs["format"], "rtsp")
            self.assertEqual(call.kwargs["options"]["allowed_media_types"], "video")
            self.assertEqual(call.kwargs["options"]["rtsp_transport"], "tcp")
            self.assertEqual(call.kwargs["options"]["protocol_whitelist"], "tcp")
            self.assertTrue(call.kwargs["timeout"])

    def test_unreliable_or_similar_views(self):
        a = (1, LIGHT, LIGHT)
        shifted = bytes(v + 30 for v in LIGHT)
        self.assertFalse(camera.compare(a, (1, shifted, shifted)))
        self.assertIsNone(camera.compare(a, (1, DARK, LIGHT)))
        self.assertIsNone(camera.compare(a, (3, DARK, DARK)))
        self.assertIsNone(camera.compare(a, (1, bytes(576), bytes(576))))

    def test_redacted_failure_and_single_auth_attempt(self):
        av = fake_av()
        for errors, expected in [
            ([PermissionError("private")], ["auth", "auth"]),
            ([TimeoutError("private"), ConnectionRefusedError("private")], ["timeout", "offline"]),
            ([source("h264", []), ValueError("private")], ["stream", "stream"]),
        ]:
            av.open.reset_mock()
            av.open.side_effect = errors
            output, stderr = io.BytesIO(), io.StringIO()
            with patch.dict(sys.modules, {"av": av}), redirect_stderr(stderr):
                code = camera.main(io.BytesIO(json.dumps(REQUEST).encode()), output)
            self.assertEqual(code, 0)
            self.assertEqual(av.open.call_count, len(errors))
            self.assertEqual(stderr.getvalue(), "")
            self.assertEqual(json.loads(output.getvalue()), {
                "channels": [{"error": error} for error in expected], "distinct": None,
            })

    def test_invalid_request_never_sends_an_error_into_stream(self):
        for request in (b"{", b"{}", b" " * 4097, b'{"op":"stream","password":"private"}'):
            output = io.BytesIO()
            self.assertNotEqual(camera.main(io.BytesIO(request), output), 0)
            self.assertEqual(output.getvalue(), b"")

    def test_real_thumbnail_and_mjpeg_if_installed(self):
        try:
            import av
        except ImportError:
            self.skipTest("Install PyAV to check real JPEG encoding")
        frame = av.VideoFrame(1280, 720, "yuv420p")
        for plane in frame.planes:
            plane.update(bytes([128]) * plane.buffer_size)
        self.assertEqual(len(camera.thumbnail(frame)), 32 * 18)
        output = io.BytesIO()
        with patch.object(camera, "open_video", return_value=source("hevc", [frame])):
            camera.stream(av, "unused", output)
        header, jpeg = output.getvalue().split(b"\r\n\r\n", 1)
        self.assertEqual(header, b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                         + str(len(jpeg) - 2).encode("ascii"))
        self.assertTrue(jpeg.startswith(b"\xff\xd8") and jpeg.endswith(b"\xff\xd9\r\n"))
        result = av.CodecContext.create("mjpeg", "r").decode(av.Packet(jpeg[:-2]))[0]
        self.assertEqual((result.width, result.height), (960, 540))


if __name__ == "__main__":
    unittest.main()
