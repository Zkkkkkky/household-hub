"""In-memory video-only playback for browsers without an HEVC decoder."""

from fractions import Fraction
import time

import av


def jpeg_stream(uri, stopped, publish):
    """Decode on an executor thread. Do not log the camera URL or AV exceptions."""
    with av.open(uri, options={"rtsp_transport": "tcp", "allowed_media_types": "video"},
                 timeout=(6.0, 5.0)) as container:
        stream = container.streams.video[0]
        stream.codec_context.thread_count = 2
        encoder = None
        due = 0.0
        index = 0
        for frame in container.decode(stream):
            if stopped.is_set():
                break
            now = time.monotonic()
            if now < due:
                continue
            due = now + 1 / 8
            if encoder is None:
                scale = min(1, 960 / frame.width, 720 / frame.height)
                encoder = av.CodecContext.create("mjpeg", "w")
                encoder.width = max(2, int(frame.width * scale) // 2 * 2)
                encoder.height = max(2, int(frame.height * scale) // 2 * 2)
                encoder.pix_fmt = "yuvj420p"
                encoder.time_base = Fraction(1, 8)
                encoder.thread_count = 1
                encoder.open()
            image = frame.reformat(width=encoder.width, height=encoder.height, format=encoder.pix_fmt)
            # HEVC inter-frame types and source timestamps do not apply to MJPEG.
            image.pict_type = av.video.frame.PictureType.NONE
            image.time_base = encoder.time_base
            image.pts = index
            index += 1
            for packet in encoder.encode(image):
                if not stopped.is_set():
                    publish(bytes(packet))
