"""Direct, video-only TP-LINK RTSP. One private request on stdin per process."""

from concurrent.futures import Future, ThreadPoolExecutor
from fractions import Fraction
from ipaddress import IPv4Address, IPv4Network
import json
import re
import sys
import time
from urllib.parse import quote


LAN = tuple(map(IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))


def urls(request):
    if set(request) != {"op", "host", "port", "username", "password", "paths"}:
        raise ValueError
    host, port = request["host"], request["port"]
    user, password = request["username"], request["password"]
    paths = request["paths"]
    if (not isinstance(host, str) or not any(IPv4Address(host) in net for net in LAN)
            or type(port) is not int or not 1 <= port <= 65535
            or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,32}", user)
            or not re.fullmatch(r"[^\x00-\x1f\x7f]{1,128}", password)
            or not isinstance(paths, list) or len(paths) != {"probe": 2, "stream": 1}.get(request["op"])
            or len(set(paths)) != len(paths)
            or not all(re.fullmatch(r"/stream[12](?:&channel=[12])?", path) for path in paths)):
        raise ValueError
    auth = f"{user}:{quote(password, safe='')}"
    if len(auth) > 127:  # libavformat truncates longer RTSP userinfo before decoding.
        raise ValueError
    return [f"rtsp://{auth}@{host}:{port}{path}" for path in paths]


def open_video(av, url):
    return av.open(url, format="rtsp", timeout=(6.0, 4.0), options={
        "protocol_whitelist": "tcp", "rtsp_transport": "tcp", "allowed_media_types": "video",
        "analyzeduration": "250000",
    })


def video_track(container):
    track = container.streams.video[0]
    if track.codec_context.name not in ("h264", "hevc"):
        raise ValueError
    track.codec_context.thread_count = 2
    return track


def thumbnail(frame):
    # FFmpeg may align each scan line. Padding must not affect the comparison.
    plane = frame.reformat(width=32, height=18, format="gray", interpolation="AREA").planes[0]
    data = bytes(plane)
    return b"".join(data[y * plane.line_size:y * plane.line_size + 32] for y in range(18))


def compare(a, b):
    """A visual cross-check, not proof of which physical lens is which."""
    if not a or not b or abs(a[0] - b[0]) > 1.0:
        return None
    # Dark, uniform or rapidly changing scenes are inconclusive. Reject very
    # similar images even if compression or the stream resolution differs.
    def distance(x, y):
        # Ignore uniform exposure differences between encoders.
        offset = (sum(x) - sum(y)) / len(x)
        return sum(abs(i - j - offset) for i, j in zip(x, y)) / len(x)

    _, x1, x2 = a
    _, y1, y2 = b
    if any(distance(p, bytes(len(p))) < 5 for p in (x1, x2, y1, y2)):
        return None
    differences = distance(x1, y1), distance(x2, y2)
    if max(differences) <= 6:
        return False
    motion = max(distance(x1, x2), distance(y1, y2))
    if min(differences) > max(18, motion * 3):
        return True
    return None


def sample(av, url, ready, other):
    try:
        with open_video(av, url) as container:
            track = video_track(container)
            ready.set_result(None)
            samples = []
            deadline = time.monotonic() + 10
            for frame in container.decode(track):
                now = time.monotonic()
                if now > deadline:
                    raise TimeoutError
                # Drain the first stream while opening the second, so we do
                # not compare the second camera with a stale startup image.
                if not other.done() or frame.is_corrupt:
                    continue
                samples.append(thumbnail(frame))
                if len(samples) == 2:
                    return {
                        "codec": track.codec_context.name, "width": frame.width,
                        "height": frame.height, "frames": len(samples),
                    }, (now, *samples)
            error = "stream"
    except (av.error.HTTPUnauthorizedError, av.error.HTTPForbiddenError):
        error = "auth"
    except (TimeoutError, av.error.ExitError, av.error.ContainerTimeoutError):
        error = "timeout"
    except (ConnectionError, OSError):
        error = "offline"
    except Exception:
        error = "stream"
    if not ready.done():
        ready.set_result(error)
    return {"error": error}, None


def probe(av, targets):
    first, second = Future(), Future()
    with ThreadPoolExecutor(max_workers=1) as worker:
        job = worker.submit(sample, av, targets[0], first, second)
        # Never try another path with credentials the device already rejected.
        if first.result(timeout=10) == "auth":
            return {"channels": [{"error": "auth"}, {"error": "auth"}], "distinct": None}
        right, b = sample(av, targets[1], second, first)
        left, a = job.result()
    return {"channels": [left, right], "distinct": compare(a, b)}


def stream(av, url, output):
    with open_video(av, url) as container:
        track = video_track(container)
        encoder = None
        due = index = 0
        for frame in container.decode(track):
            now = time.monotonic()
            if now < due or frame.is_corrupt:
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
            image.pict_type = av.video.frame.PictureType.NONE
            image.time_base = encoder.time_base
            image.pts = index
            index += 1
            for packet in encoder.encode(image):
                output.write(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                             + str(packet.size).encode("ascii") + b"\r\n\r\n" + bytes(packet) + b"\r\n")
                output.flush()


def main(source, output):
    try:
        line = source.readline(4097)
        if len(line) > 4096:
            return 1
        request = json.loads(line.decode("utf-8"))
        targets = urls(request)
        import av

        av.logging.set_libav_level(-8)  # AV_LOG_QUIET. URLs can contain credentials.
        if request["op"] == "probe":
            result = probe(av, targets)
            output.write(json.dumps(result, separators=(",", ":")).encode("ascii") + b"\n")
            return 0
        stream(av, targets[0], output)
    except Exception:
        # Never print an exception, URL or Python traceback to the parent.
        return 1
    return 1  # Unexpected end of a live stream.


if __name__ == "__main__":
    sys.exit(main(sys.stdin.buffer, sys.stdout.buffer))
