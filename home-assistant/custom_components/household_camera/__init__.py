"""Authenticated MJPEG for existing Home Assistant ONVIF entities."""

import asyncio
import threading
from urllib.parse import urlsplit

from aiohttp import web
from homeassistant.auth.permissions.const import POLICY_READ
from homeassistant.components.camera import async_get_stream_source
from homeassistant.components.http import HomeAssistantView
from homeassistant.components.http.const import KEY_HASS_USER
from homeassistant.helpers import config_validation as cv, entity_registry as er

from .encoder import jpeg_stream

DOMAIN = "household_camera"
CONFIG_SCHEMA = cv.empty_config_schema(DOMAIN)


async def async_setup(hass, config):
    hass.http.register_view(CompatibleVideo(hass))
    return True


class Feed:
    """Share one decoder per source, keeping just the latest JPEG for each viewer."""

    def __init__(self):
        self.stopped = threading.Event()
        self.viewers = set()

    def offer(self, jpeg):
        for queue in self.viewers:
            if queue.full():
                queue.get_nowait()
            queue.put_nowait(jpeg)


class CompatibleVideo(HomeAssistantView):
    url = "/api/household_camera/{entity_id}/live.mjpeg"
    name = "api:household_camera:live"
    requires_auth = True

    def __init__(self, hass):
        self.hass = hass
        self.feeds = {}

    async def _run(self, entity_id, feed):
        try:
            async with asyncio.timeout(8):
                uri = await async_get_stream_source(self.hass, entity_id)
            if feed.stopped.is_set() or not uri or urlsplit(uri).scheme != "rtsp":
                return

            def publish(jpeg):
                self.hass.loop.call_soon_threadsafe(feed.offer, jpeg)

            await self.hass.async_add_executor_job(jpeg_stream, uri, feed.stopped, publish)
        except Exception:
            # A library exception can contain a complete authenticated RTSP URI.
            # The closed queue reports failure without disclosing that URI.
            pass
        finally:
            feed.stopped.set()
            feed.offer(None)
            if self.feeds.get(entity_id) is feed:
                del self.feeds[entity_id]

    async def get(self, request, entity_id):
        user = request.get(KEY_HASS_USER)
        if not user or not user.permissions.check_entity(entity_id, POLICY_READ):
            raise web.HTTPForbidden()
        entry = er.async_get(self.hass).async_get(entity_id)
        if not entity_id.startswith("camera.") or not entry or entry.platform != "onvif" or entry.disabled_by:
            raise web.HTTPNotFound()
        state = self.hass.states.get(entity_id)
        if not state or state.state in ("unavailable", "unknown", "off"):
            raise web.HTTPServiceUnavailable()
        queue = asyncio.Queue(maxsize=1)
        feed = self.feeds.get(entity_id)
        if feed is None:
            self.feeds[entity_id] = feed = Feed()
            feed.viewers.add(queue)
            self.hass.async_create_background_task(self._run(entity_id, feed), "ONVIF compatible video")
        else:
            feed.viewers.add(queue)
        response = web.StreamResponse(headers={
            "Content-Type": "multipart/x-mixed-replace; boundary=frame",
            "Cache-Control": "no-store",
        })
        try:
            while True:
                async with asyncio.timeout(16 if not response.prepared else 8):
                    jpeg = await queue.get()
                    if jpeg is None:
                        break
                    if not response.prepared:
                        await response.prepare(request)
                    await response.write(
                        b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                        + str(len(jpeg)).encode("ascii") + b"\r\n\r\n" + jpeg + b"\r\n"
                    )
        except (ConnectionError, TimeoutError):
            pass
        finally:
            feed.viewers.discard(queue)
            if not feed.viewers:
                feed.stopped.set()
                if self.feeds.get(entity_id) is feed:
                    del self.feeds[entity_id]
        if not response.prepared:
            raise web.HTTPBadGateway()
        return response
