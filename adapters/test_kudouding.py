"""Offline checks for the LAN camera worker. No device or credential store."""

from contextlib import nullcontext, redirect_stderr
from io import BytesIO, StringIO
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch

with patch.object(sys, "path", [str(Path(__file__).resolve().parent), *sys.path]):
    import haimababi
    import kudouding as camera


URL = "rtsp://viewer:private%40key@192.168.1.2/live"


def request(op, url=URL):
    return BytesIO(json.dumps({"op": op, "url": url}).encode())


def video(av, codec="libx264", count=36, bframes=2):
    """Generate Annex B input with timestamps matching RTSP's 90 kHz clock."""
    encoded = BytesIO()
    with av.open(encoded, "w", format="mpegts") as source:
        track = source.add_stream(codec, rate=15)
        context = track.codec_context
        context.width, context.height, context.pix_fmt = 160, 90, "yuv420p"
        context.thread_count = 1
        context.max_b_frames = bframes
        context.gop_size = 15
        context.options = {"preset": "ultrafast"}
        if codec == "libx265":
            context.options["x265-params"] = "pools=none:frame-threads=1:log-level=error"
        for i in range(count):
            image = av.VideoFrame(160, 90, "yuv420p")
            image.pts = i
            for plane in image.planes:
                plane.update(bytes([(i * 5) % 256]) * plane.buffer_size)
            source.mux(track.encode(image))
        source.mux(track.encode())
    return encoded.getvalue()


class Pipe:
    """stdout cannot be rewound, even to fill in an MP4 length."""

    def __init__(self):
        self.data = bytearray()
        self.writes = []

    def write(self, data):
        self.data.extend(data)
        return len(data)

    def flush(self):
        self.writes.append(len(self.data))


class KudoudingTests(unittest.TestCase):
    def test_only_the_authorized_worker_supports_original_and_private_targets(self):
        with patch.dict(sys.modules, {"av": MagicMock()}), redirect_stderr(StringIO()) as errors, \
                patch.object(camera, "open_video", side_effect=OSError(URL)) as opening:
            output = BytesIO()
            self.assertNotEqual(haimababi.main(request("original"), output), 0)
            for url in ("rtsp://example.org/live", "rtsp://8.8.8.8/test", URL + "%0a", "file:///local"):
                self.assertNotEqual(camera.main(request("original", url), output), 0)
            self.assertNotEqual(camera.main(request("other"), output), 0)
            opening.assert_not_called()
            self.assertNotEqual(camera.main(request("original"), output), 0)
            self.assertEqual(opening.call_count, 1)
            self.assertEqual(errors.getvalue(), "")
            self.assertEqual(output.getvalue(), b"")

    def test_mjpeg_and_probe_share_the_existing_read_only_worker(self):
        report = {"codec": "hevc", "width": 2560, "height": 1440, "frames": 2}
        with patch.dict(sys.modules, {"av": MagicMock()}), patch.object(haimababi, "stream") as play, \
                patch.object(haimababi, "sample", return_value=(report, None)) as probe:
            output = BytesIO()
            self.assertEqual(camera.main(request("probe"), output), 0)
            self.assertEqual(json.loads(output.getvalue()), report)
            self.assertEqual(probe.call_args.args[1], URL)
            self.assertNotEqual(camera.main(request("stream"), output), 0)  # unexpected EOF
            self.assertEqual(play.call_args.args[1:], (URL, output))

    def test_non_seekable_fragments_are_silent_decodable_and_keep_original_video(self):
        try:
            import av
        except ImportError:
            self.skipTest("install the camera environment for the real remux test")
        for codec, tag in (("libx264", "avc1"), ("libx265", "hvc1")):
            with self.subTest(codec=codec):
                source = video(av, codec)
                pipe = Pipe()
                with av.open(BytesIO(source)) as original:
                    expected = [frame.pts for frame in original.decode(video=0)]
                with patch.object(camera, "open_video", return_value=av.open(BytesIO(source))):
                    camera.original(av, URL, pipe)
                self.assertEqual(pipe.data[4:8], b"ftyp")
                self.assertIn(b"moof", pipe.data[:pipe.writes[-1]])
                self.assertGreaterEqual(pipe.data.count(b"mdat"), 2)
                self.assertNotIn(b"private", pipe.data)
                with av.open(BytesIO(pipe.data)) as mp4:
                    self.assertEqual(len(mp4.streams), 1)
                    stream = mp4.streams.video[0]
                    self.assertEqual(stream.codec_context.codec_tag, tag)
                    self.assertEqual((stream.codec_context.width, stream.codec_context.height), (160, 90))
                    decoded = [frame.pts for frame in mp4.decode(stream)]
                    self.assertEqual([pts - decoded[0] for pts in decoded], [pts - expected[0] for pts in expected])
                    self.assertEqual(len(decoded), 36)

    def test_partial_first_gop_and_missing_rtp_timestamps_start_on_a_decodable_frame(self):
        try:
            import av
        except ImportError:
            self.skipTest("install the camera environment for the real remux test")
        pipe = Pipe()
        with av.open(BytesIO(video(av, bframes=0))) as source:
            class Live:
                streams = source.streams

                def demux(self, track):
                    for i, packet in enumerate(source.demux(track)):
                        if i < 3:
                            continue
                        packet.dts = None
                        if i in (15, 20):
                            packet.pts = None
                        yield packet

            with patch.object(camera, "open_video", return_value=nullcontext(Live())):
                camera.original(av, URL, pipe)
        with av.open(BytesIO(pipe.data)) as mp4:
            frames = list(mp4.decode(video=0))
            self.assertTrue(frames[0].key_frame)
            self.assertEqual([frame.pts for frame in frames], [i * 6000 for i in range(21)])


if __name__ == "__main__":
    if sys.argv[1:] == ["--sample-mp4"]:
        # Chrome regression fixture. Only generated pixels enter this pipe.
        import av

        data = video(av, count=90)
        with patch.object(camera, "open_video", return_value=av.open(BytesIO(data))):
            camera.original(av, URL, sys.stdout.buffer)
    else:
        unittest.main()
