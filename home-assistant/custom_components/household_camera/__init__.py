"""Authenticated MJPEG for existing Home Assistant ONVIF entities."""

import asyncio
from collections import Counter
from time import monotonic_ns
from urllib.parse import urlsplit

from aiohttp import web
import voluptuous as vol
from homeassistant.auth.permissions.const import POLICY_READ
from homeassistant.components.camera import async_get_stream_source
from homeassistant.components.http import HomeAssistantView
from homeassistant.components.http.const import KEY_HASS_USER
from homeassistant.const import EVENT_HOMEASSISTANT_STARTED, EVENT_HOMEASSISTANT_STOP
from homeassistant.core import callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.storage import Store

from .encoder import jpeg_stream
from .feeds import DecoderPool
from .profiles import load_policies, valid_camera_id, validate_profiles, yaml_policy

DOMAIN = "household_camera"
INITIAL_SMART_PROFILES = "initial_smart_profiles"
CONFIG_SCHEMA = vol.Schema({
    vol.Optional(DOMAIN): vol.All(
        lambda value: {} if value is None else value,
        vol.Schema({vol.Optional(INITIAL_SMART_PROFILES): validate_profiles}),
    ),
}, extra=vol.ALLOW_EXTRA)


async def async_setup(hass, config):
    video = CompatibleVideo(hass)
    profiles = (config.get(DOMAIN) or {}).get(INITIAL_SMART_PROFILES, {})
    policy = CameraPolicies(hass, video, profiles)
    hass.http.register_view(CameraSourceGroups(hass))
    hass.http.register_view(video)
    hass.http.register_view(policy)

    @callback
    def stop(_event):
        video.pool.shutdown()
        if policy.task:
            policy.task.cancel()

    @callback
    def start(_event):
        policy.task = hass.async_create_background_task(policy.monitor(), "ONVIF camera policies")

    hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, stop)
    if hass.is_running:
        start(None)
    else:
        hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STARTED, start)
    return True


def _entry(hass, entity_id):
    if not isinstance(entity_id, str) or not entity_id.startswith("camera."):
        return None
    entry = er.async_get(hass).async_get(entity_id)
    if entry and entry.platform == "onvif" and not entry.disabled_by:
        return entry
    return None


def _source_key(entry):
    # Renaming/reusing an entity ID must not transfer an old permission.
    return getattr(entry, "id", None) or getattr(entry, "unique_id", None)


def _available(hass, entity_id):
    state = hass.states.get(entity_id)
    return state and state.state not in ("unavailable", "unknown", "off")


def _allowed(user, entity_id):
    return (user and getattr(user, "is_active", True) and
            user.permissions.check_entity(entity_id, POLICY_READ))


class CameraSourceGroups(HomeAssistantView):
    """Compare ONVIF profiles without starting video or exporting stream URLs."""

    url = "/api/household_camera/source_groups"
    name = "api:household_camera:source_groups"
    requires_auth = True

    def __init__(self, hass):
        self.hass = hass

    def _identity(self, user, entity_id):
        if _allowed(user, entity_id) and _available(self.hass, entity_id):
            entry = _entry(self.hass, entity_id)
            if entry and entry.device_id and entry.id:
                return entry.device_id, entry.id
        return None

    async def _uri(self, user, entity_id, identity):
        if self._identity(user, entity_id) != identity:
            return None
        try:
            async with asyncio.timeout(2):
                uri = await async_get_stream_source(self.hass, entity_id)
            if isinstance(uri, str):
                parsed = urlsplit(uri)
                if parsed.scheme == "rtsp" and parsed.hostname:
                    return uri
        except Exception:
            # Errors can contain credentials. Unresolved entities stay separate.
            pass
        return None

    async def post(self, request):
        user = request.get(KEY_HASS_USER)
        if not user or not user.is_active:
            raise web.HTTPForbidden()
        if request.content_type != "application/json":
            raise web.HTTPBadRequest()
        try:
            data = await request.json()
        except ValueError:
            raise web.HTTPBadRequest() from None
        if not isinstance(data, dict) or set(data) != {"entityIds"}:
            raise web.HTTPBadRequest()
        ids = data["entityIds"]
        if (not isinstance(ids, list) or not 2 <= len(ids) <= 16
                or not all(map(valid_camera_id, ids)) or len(set(ids)) != len(ids)):
            raise web.HTTPBadRequest()

        sources = {eid: key for eid in ids if (key := self._identity(user, eid))}
        counts = Counter(device for device, _ in sources.values())
        candidates = [(eid, key) for eid, key in sources.items() if counts[key[0]] > 1]
        uris = await asyncio.gather(*(self._uri(user, eid, key) for eid, key in candidates))
        # Recheck every row after the last lookup, including rows that finished first.
        groups = {}
        for (eid, key), uri in zip(candidates, uris):
            if uri and self._identity(user, eid) == key:
                groups.setdefault((key[0], uri), []).append(eid)
        return web.json_response({"groups": [g for g in groups.values() if len(g) >= 2]},
                                 headers={"Cache-Control": "no-store"})


class CompatibleVideo(HomeAssistantView):
    url = "/api/household_camera/{entity_id}/live.mjpeg"
    name = "api:household_camera:live"
    requires_auth = True

    def __init__(self, hass):
        self.hass = hass
        self.pool = DecoderPool(hass.loop, self._start)
        self.feeds = self.pool.feeds

    def _start(self, entity_id, feed):
        self.hass.async_create_background_task(self._run(entity_id, feed), "ONVIF compatible video")

    async def _run(self, entity_id, feed):
        try:
            if not _available(self.hass, entity_id) or _source_key(_entry(self.hass, entity_id)) != feed.source:
                return
            async with asyncio.timeout(8):
                uri = await async_get_stream_source(self.hass, entity_id)
            if feed.stopped.is_set() or not uri or urlsplit(uri).scheme != "rtsp":
                return

            def publish(jpeg):
                self.hass.loop.call_soon_threadsafe(feed.offer, jpeg, monotonic_ns())

            await self.hass.async_add_executor_job(jpeg_stream, uri, feed.stopped, publish)
        except Exception:
            # A library exception can contain a complete authenticated RTSP URI.
            # The closed queue reports failure without disclosing that URI.
            pass
        finally:
            self.pool.failed(entity_id, feed)

    async def get(self, request, entity_id):
        user = request.get(KEY_HASS_USER)
        if not _allowed(user, entity_id):
            raise web.HTTPForbidden()
        entry = _entry(self.hass, entity_id)
        if not entry:
            raise web.HTTPNotFound()
        if self.pool.closed or not _available(self.hass, entity_id):
            raise web.HTTPServiceUnavailable()
        seconds = request.headers.get("X-Household-Idle", "")
        hold = int(seconds) if seconds.isascii() and seconds.isdigit() and len(seconds) <= 2 else 0
        source = _source_key(entry)
        feed, queue = self.pool.subscribe(entity_id, source, hold if 0 < hold <= 60 else 0)
        response = web.StreamResponse(headers={
            "Content-Type": "multipart/x-mixed-replace; boundary=frame",
            "Cache-Control": "no-store",
            "X-Household-Reused": "1" if feed.last_frame is not None else "0",
        })
        try:
            while True:
                async with asyncio.timeout(16 if not response.prepared else 8):
                    jpeg = await queue.get()
                    if (jpeg is None or feed.stopped.is_set() or not _allowed(user, entity_id)
                            or not _available(self.hass, entity_id)
                            or _source_key(_entry(self.hass, entity_id)) != source):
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
            self.pool.unsubscribe(entity_id, feed, queue)
        if not response.prepared:
            raise web.HTTPBadGateway()
        return response


class CameraPolicies(HomeAssistantView):
    """Only an HA administrator can choose individual ONVIF profiles."""

    url = "/api/household_camera/policies"
    name = "api:household_camera:policies"
    requires_auth = True

    def __init__(self, hass, video, profiles=None):
        self.hass = hass
        self.pool = video.pool
        self.profiles = profiles or {}
        self.store = Store(hass, 1, "household_camera.policies")
        self.task = None
        self.ready = False
        self.lock = asyncio.Lock()
        self.policies = {}

    async def monitor(self):
        self.policies = await load_policies(
            self.store, self.profiles, lambda entity_id: _entry(self.hass, entity_id)
        )
        while not self.pool.closed:
            async with self.lock:
                for entity_id, policy in list(self.policies.items()):
                    try:
                        if isinstance(policy, dict) and policy.get("origin") == "yaml":
                            entry = _entry(self.hass, entity_id)
                            valid = policy == yaml_policy(entity_id, self.profiles, entry)
                        else:
                            user = await self.hass.auth.async_get_user(policy["admin"])
                            valid = user and user.is_admin and _allowed(user, entity_id)
                            entry = _entry(self.hass, entity_id)
                        source = _source_key(entry)
                        if not valid or not source or source != policy["source"]:
                            self.pool.configure(entity_id, None, "eco")
                            del self.policies[entity_id]
                            await self.store.async_save(self.policies)
                            continue
                        if entity_id not in self.pool.modes:
                            self.pool.configure(entity_id, source, policy["mode"])
                        feed = self.pool.feeds.get(entity_id)
                        if feed and (not _available(self.hass, entity_id) or
                                     (feed.last_frame and monotonic_ns() - feed.last_frame > 8_000_000_000)):
                            self.pool.failed(entity_id, feed)
                    except (KeyError, TypeError, ValueError):
                        # A changed registry or exhausted resource budget may not
                        # silently warm an unverified camera.
                        self.pool.configure(entity_id, None, "eco")
                self.ready = True
            await asyncio.sleep(10)

    def _admin(self, request):
        user = request.get(KEY_HASS_USER)
        if not user or not user.is_admin or not user.is_active:
            raise web.HTTPForbidden()
        if not self.ready or self.pool.closed:
            raise web.HTTPServiceUnavailable()
        return user

    async def get(self, request):
        user = self._admin(request)
        rows = []
        for entity_id in set(self.policies) | set(self.pool.feeds):
            if not _allowed(user, entity_id):
                continue
            policy = self.policies.get(entity_id, {})
            feed = self.pool.feeds.get(entity_id)
            rows.append({
                "entityId": entity_id, "mode": policy.get("mode", "eco"),
                "effective": self.pool.mode(entity_id, _source_key(_entry(self.hass, entity_id))),
                "decoding": bool(feed and feed.last_frame),
                "viewers": len(feed.viewers) if feed else 0,
            })
        return web.json_response({"cameras": rows, "limit": self.pool.idle_limit},
                                 headers={"Cache-Control": "no-store"})

    async def post(self, request):
        user = self._admin(request)
        if request.content_type != "application/json":
            raise web.HTTPBadRequest()
        try:
            data = await request.json()
        except ValueError as exc:
            raise web.HTTPBadRequest() from exc
        if not isinstance(data, dict) or set(data) != {"entityId", "mode"}:
            raise web.HTTPBadRequest()
        entity_id, mode = data["entityId"], data["mode"]
        if mode not in ("eco", "smart", "resident"):
            raise web.HTTPBadRequest()
        async with self.lock:
            source = _source_key(_entry(self.hass, entity_id))
            if not source or not _allowed(user, entity_id):
                raise web.HTTPForbidden()
            if mode != "eco" and not _available(self.hass, entity_id):
                raise web.HTTPServiceUnavailable()
            previous = self.policies.get(entity_id)
            try:
                self.pool.configure(entity_id, source, mode)
            except ValueError as exc:
                raise web.HTTPConflict() from exc
            updated = dict(self.policies)
            if mode == "eco":
                updated.pop(entity_id, None)
            else:
                updated[entity_id] = {"mode": mode, "source": source, "admin": user.id}
            try:
                await self.store.async_save(updated)
            except Exception:
                self.pool.configure(entity_id, source, "eco")
                if previous and previous.get("source") == source:
                    self.pool.configure(entity_id, source, previous["mode"])
                raise web.HTTPServiceUnavailable() from None
            self.policies = updated
        return await self.get(request)
