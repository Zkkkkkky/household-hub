"""Read-only RTSP input for one explicitly authorized SC-AI28 video source."""

from concurrent.futures import Future
from ipaddress import IPv4Address
import json
from pathlib import Path
import re
import sys
from urllib.parse import unquote

# The worker runs in isolated mode. Resolve the existing RTSP decoder relative
# to this file, never from the current directory or from user-provided paths.
sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from tplink_camera import LAN, sample, stream
finally:
    sys.path.pop(0)


def validate(request, *, allow_original=False):
    operations = ("probe", "stream", "original") if allow_original else ("probe", "stream")
    if set(request) != {"op", "url"} or request["op"] not in operations:
        raise ValueError
    source = request["url"]
    if not isinstance(source, str) or len(source) > 1536 or re.search(
        r"[^!-~]|[#\\]|%(?![\da-fA-F]{2})", source
    ) or re.search(r"[\x00-\x1f\x7f]", unquote(source, errors="strict")):
        raise ValueError
    parts = re.fullmatch(
        r"rtsp://(?:([\w.~-]+:[\w.!$&'()*+,=:%~-]+)@)?([\d.]+)(?::([1-9]\d{0,4}))?(/.*)?", source
    )
    if not parts or len(parts[1] or "") > 127 or int(parts[3] or 554) > 65535:
        raise ValueError
    if parts[2] != "127.0.0.1" and not any(IPv4Address(parts[2]) in network for network in LAN):
        raise ValueError
    return source


def main(source, output, *, original=None):
    try:
        line = source.readline(4097)
        if len(line) > 4096:
            return 1
        request = json.loads(line)
        url = validate(request, allow_original=original is not None)
        import av

        av.logging.set_libav_level(-8)
        if request["op"] == "probe":
            ready = Future()
            report, _ = sample(av, url, ready, ready)
            output.write(json.dumps(report).encode("ascii"))
            return 0
        if request["op"] == "original":
            original(av, url, output)
        else:
            stream(av, url, output)
    except Exception:
        # No diagnostics containing credentials or video addresses on either pipe.
        return 1
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.stdin.buffer, sys.stdout.buffer))
