"""Exercise the HA view with a generated HEVC pattern and a fake ONVIF registry.

Run in a disposable HA container with networking disabled. No HA configuration
or credentials are read. The client's HTTP request stays on loopback.
"""

import asyncio
from io import BytesIO
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from PIL import Image

from custom_components import household_camera as camera


async def simulate(path):
    loop = asyncio.get_running_loop()
    tasks = []
    calls = []

    def background(coro, _name):
        tasks.append(asyncio.create_task(coro))

    def encode(_uri, stopped, publish):
        calls.append(stopped)
        camera.encoder.jpeg_stream(path, stopped, publish)

    async def get_source(_hass, entity_id):
        assert entity_id == "camera.test"
        return "rtsp://simulation.invalid/no-network"

    hass = SimpleNamespace(
        loop=loop,
        states=SimpleNamespace(get=lambda _: SimpleNamespace(state="idle")),
        async_add_executor_job=asyncio.to_thread,
        async_create_background_task=background,
    )
    registry = SimpleNamespace(async_get=lambda entity: SimpleNamespace(
        platform="onvif" if entity == "camera.test" else "ecovacs_live", disabled_by=None,
    ))
    view = camera.CompatibleVideo(hass)

    async def handler(request):
        permission = lambda entity, action: action == "read" and entity != "camera.denied"
        request[camera.KEY_HASS_USER] = SimpleNamespace(permissions=SimpleNamespace(check_entity=permission))
        return await view.get(request, request.match_info["entity_id"])

    app = web.Application()
    app.router.add_get(view.url, handler)
    with (
        patch.object(camera.er, "async_get", return_value=registry),
        patch.object(camera, "async_get_stream_source", get_source),
        patch.object(camera, "jpeg_stream", encode),
    ):
        async with TestClient(TestServer(app)) as client:
            async def fetch(entity):
                return await client.get(view.url.format(entity_id=entity))

            assert (await fetch("camera.denied")).status == 403
            assert (await fetch("camera.robot")).status == 404
            assert not calls
            first, second = await asyncio.gather(fetch("camera.test"), fetch("camera.test"))
            for response in (first, second):
                assert response.status == 200
                assert response.headers["Content-Type"] == "multipart/x-mixed-replace; boundary=frame"
                for _ in range(2):
                    header = await response.content.readuntil(b"\r\n\r\n")
                    assert header.startswith(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ")
                    length = int(header.split(b": ")[-1].strip())
                    frame = await response.content.readexactly(length)
                    assert await response.content.readexactly(2) == b"\r\n"
                    image = Image.open(BytesIO(frame))
                    assert image.format == "JPEG" and image.size == (960, 540)
                    image.verify()
                response.close()
            assert len(calls) == 1
            await asyncio.wait_for(asyncio.gather(*tasks), 7)
            assert not view.feeds and calls[0].is_set()
    print("HEVC to MJPEG, permissions, two clients sharing one decoder and cleanup passed")


if __name__ == "__main__":
    with TemporaryDirectory() as root:
        source = str(Path(root) / "pattern.ts")
        subprocess.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=2560x1440:rate=15",
            "-frames:v", "45", "-c:v", "libx265", "-preset", "ultrafast",
            "-x265-params", "pools=none:frame-threads=2:log-level=error",
            "-pix_fmt", "yuv420p", "-f", "mpegts", source,
        ], check=True, timeout=40)
        asyncio.run(asyncio.wait_for(simulate(source), 15))
