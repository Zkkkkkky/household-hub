"""Exercise watch cleanup and negotiation without credentials or a camera."""

import asyncio
import json
from pathlib import Path
import sys
from unittest import IsolatedAsyncioTestCase
from unittest.mock import Mock, MagicMock, patch


adapter = Path(__file__).resolve().parents[1] / "ecovacs-live"
with patch.object(sys, "path", [str(adapter), *sys.path]):
    from watch import Watch, is_x1_omni, ping_result, x1_offer


def make_watch(http):
    return Watch(http, "https://portal.invalid/", "viewer", {
        "videoTrackId": "track", "lang": "en", "plat": "Android", "av": "1",
        "pwd": "sensitive", "auth": "sensitive", "did": "sensitive",
    }, {"ts": "old", "sign": "old"}, lambda ts: "signature-" + ts)


class WatchTests(IsolatedAsyncioTestCase):
    async def test_end_only_own_watch_once_with_fresh_signature(self):
        http = MagicMock()
        response = http.get.return_value.__aenter__.return_value
        response.status = 200
        response.read.return_value = b'{"ret":"ok"}'
        watch = make_watch(http)
        await asyncio.gather(watch.close(), watch.close())
        http.get.assert_called_once()
        args, kwargs = http.get.call_args
        self.assertEqual(args, ("https://portal.invalid/api/appsvr/akvs/end_watch",))
        self.assertEqual(kwargs["params"], {
            "videoTrackId": "track", "lang": "en", "plat": "Android", "av": "1", "sid": "viewer",
        })
        self.assertFalse(kwargs["allow_redirects"])
        self.assertEqual(kwargs["timeout"], 10)
        self.assertNotEqual(kwargs["headers"]["ts"], "old")
        self.assertEqual(kwargs["headers"]["sign"], "signature-" + kwargs["headers"]["ts"])

    async def test_end_failure_does_not_leak_or_retry(self):
        http = Mock()
        http.get.side_effect = TimeoutError("private url")
        watch = make_watch(http)
        with self.assertLogs("watch", "WARNING") as logs:
            await watch.close()
            await watch.close()
        http.get.assert_called_once()
        self.assertIn("(timeout)", str(logs.output))
        self.assertNotIn("private", str(logs.output))

    async def test_cloud_status_does_not_include_server_response_or_viewer_id(self):
        for status, body, reason in [
            (403, b"private", "http_403"),
            (200, b'{"ret":"fail","msg":"private"}', "rejected"),
            (200, b"private", "invalid_response"),
            (200, b'{"ret":"private"}', "unconfirmed"),
        ]:
            http = MagicMock()
            response = http.get.return_value.__aenter__.return_value
            response.status = status
            response.read.return_value = body
            with self.assertLogs("watch", "WARNING") as logs:
                await make_watch(http).close()
            self.assertIn(f"({reason})", str(logs.output))
            self.assertNotRegex(str(logs.output), "private|viewer")

    def test_ping_ack_does_not_assume_http_success_is_device_success(self):
        for value in ["", "null", "{}", "unrecognized", '{"code":0}', '{"body":{"code":false}}']:
            self.assertEqual(ping_result(200, value), "unknown")
        self.assertEqual(ping_result(403, ""), "rejected")
        self.assertEqual(ping_result(200, '{"ret":"fail"}'), "rejected")
        self.assertEqual(ping_result(200, '{"body":{"code":1}}'), "rejected")
        inner = json.dumps({"body": {"code": "0"}})
        self.assertEqual(ping_result(200, json.dumps({"resp": inner})), "ok")

    def test_native_video_only_for_x1_omni_product_metadata(self):
        self.assertTrue(is_x1_omni({"device_name": "DEEBOT X1 OMNI"}))
        self.assertTrue(is_x1_omni({"deviceName": "x1 omni"}))
        self.assertFalse(is_x1_omni({"nick": "DEEBOT X1 OMNI", "model": "DEEBOT X1E OMNI"}))
        self.assertFalse(is_x1_omni({"model": "DEEBOT T90 OMNI"}))
        head = "v=0\r\nm=audio 9 RTP/AVP 0\r\na=ssrc:1 cname:audio\r\n"
        video = "m=video 9 RTP/AVP 101 99 97\r\na=recvonly\r\na=mid:1\r\n"
        sources = "a=ssrc-group:FID 1 2\r\na=msid:test\r\na=ssrc:2 cname:video\r\n"
        formats = "a=fmtp:101 profile-level-id=42e01f\r\na=fmtp:99 profile-level-id=42001f\r\n"
        self.assertEqual(x1_offer(head + video + sources + formats), head + video + formats)
        with self.assertRaises(ValueError):
            x1_offer(head + video.replace("recvonly", "sendrecv"))
