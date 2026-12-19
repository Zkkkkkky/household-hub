"""Isolated coverage for the SC-AI28 source and decoder boundary."""

from contextlib import redirect_stderr
from io import BytesIO, StringIO
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch

with patch.object(sys, "path", [str(Path(__file__).resolve().parent), *sys.path]):
    import haimababi as camera


class HaimababiTests(unittest.TestCase):
    def test_local_rtsp_only(self):
        for url in ("rtsp://127.0.0.1:8554/live", "rtsp://user:p%40ss@10.0.0.1/stream?quality=1",
                    "rtsp://172.16.0.2", "rtsp://192.168.1.2/live"):
            self.assertEqual(camera.validate({"op": "stream", "url": url}), url)
        for url in (None, "https://192.168.0.1", "rtsp://example.org", "rtsp://127.1", "rtsp://1.2.3.4",
                    "rtsp://172.32.0.1", "rtsp://127.0.0.1:65536/test", "rtsp://192.168.1.2@external/",
                    "rtsp://127.0.0.1/path%0a", "rtsp://10.0.0.1/path\r", "rtsp://10.0.0.1/" + "a" * 1536):
            with self.assertRaises(ValueError):
                camera.validate({"op": "probe", "url": url})

    def test_probe_and_play_delegate_to_the_same_video_decoder_without_exposing_credentials(self):
        url = "rtsp://viewer:private@127.0.0.1:8554/test"
        av = MagicMock()
        report = {"codec": "h264", "width": 640, "height": 360, "frames": 2}
        with patch.dict(sys.modules, {"av": av}), patch.object(camera, "sample", return_value=(report, None)) as probe, \
                patch.object(camera, "stream", side_effect=OSError(url)) as play, redirect_stderr(StringIO()) as errors:
            output = BytesIO()
            request = lambda op: BytesIO(json.dumps({"op": op, "url": url}).encode("utf-8"))
            self.assertEqual(camera.main(request("probe"), output), 0)
            self.assertEqual(json.loads(output.getvalue()), report)
            self.assertEqual(probe.call_args.args[:2], (av, url))
            self.assertIs(probe.call_args.args[2], probe.call_args.args[3])
            output = BytesIO()
            self.assertNotEqual(camera.main(request("stream"), output), 0)
            play.assert_called_once_with(av, url, output)
            for invalid in (request("move"), BytesIO(b"{" + b"a" * 4096)):
                self.assertNotEqual(camera.main(invalid, output), 0)
            self.assertEqual(output.getvalue(), b"")
            self.assertEqual(errors.getvalue(), "")
