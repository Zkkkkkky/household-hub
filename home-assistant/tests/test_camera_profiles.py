"""Offline ONVIF source and policy tests with in-memory HA registry and storage."""

import asyncio
from copy import deepcopy
from pathlib import Path
import sys
from types import SimpleNamespace as NS
from unittest import IsolatedAsyncioTestCase, main
from unittest.mock import AsyncMock, Mock, patch


def _load():
    components = Path(__file__).resolve().parents[1] / "custom_components"
    web = NS(HTTPForbidden=PermissionError, HTTPBadRequest=ValueError, json_response=lambda data, **_: data)
    with patch.object(sys, "path", [str(components), *sys.path]), patch.dict(sys.modules, {
        "aiohttp": NS(web=web),
        "voluptuous": Mock(),
        "homeassistant.auth.permissions.const": NS(POLICY_READ="read"),
        "homeassistant.components.camera": NS(async_get_stream_source=AsyncMock()),
        "homeassistant.components.http": NS(HomeAssistantView=object),
        "homeassistant.components.http.const": NS(KEY_HASS_USER="user"),
        "homeassistant.const": NS(EVENT_HOMEASSISTANT_STARTED="started", EVENT_HOMEASSISTANT_STOP="stop"),
        "homeassistant.core": NS(callback=lambda fn: fn),
        "homeassistant.helpers": NS(entity_registry=NS(async_get=lambda hass: hass.registry)),
        "homeassistant.helpers.storage": NS(Store=lambda hass, *_: hass.store),
        "household_camera.encoder": NS(jpeg_stream=Mock()),
    }):
        import household_camera
        return household_camera


camera = _load()
ENTITY = "camera.test_main"
SOURCE = "a" * 32
PROFILES = {ENTITY: SOURCE}


class Request(dict):
    content_type = "application/json"

    async def json(self):
        return self["input"]


class CameraViews(IsolatedAsyncioTestCase):
    def setUp(self):
        self.saved = None
        self.entries = {ENTITY: NS(platform="onvif", disabled_by=None, id=SOURCE)}
        self.views = []
        self.user = NS(id="admin", is_admin=True, is_active=True, permissions=NS(check_entity=Mock(return_value=True)))
        self.hass = NS(
            loop=Mock(), registry=NS(async_get=self.entries.get), is_running=False,
            http=NS(register_view=self.views.append), bus=NS(async_listen_once=Mock()),
            store=NS(async_load=AsyncMock(side_effect=lambda: deepcopy(self.saved)),
                     async_save=AsyncMock(side_effect=self.save)),
            auth=NS(async_get_user=AsyncMock(return_value=self.user)),
            states=NS(get=lambda _: NS(state="idle")), async_create_background_task=Mock(),
        )

    def save(self, value):
        self.saved = deepcopy(value)

    async def boot(self, profiles=PROFILES):
        config = {"household_camera": {"initial_smart_profiles": profiles} if profiles else None}
        self.assertTrue(await camera.async_setup(self.hass, config))
        self.groups, self.video, policy = self.views[-3:]
        self.addCleanup(self.video.pool.shutdown)
        # End the monitor after one real validation pass without a ten-second sleep.
        with patch.object(camera, "asyncio", NS(sleep=AsyncMock(side_effect=InterruptedError))):
            with self.assertRaises(InterruptedError):
                await policy.monitor()
        self.assertTrue(policy.ready)
        return policy


class SourceGroups(CameraViews):
    async def asyncSetUp(self):
        self.ids = [f"camera.profile_{i}" for i in range(16)]
        self.entries.clear()
        self.entries.update({
            eid: NS(platform="onvif", disabled_by=None, device_id="one", id=str(i))
            for i, eid in enumerate(self.ids)
        })
        await self.boot({})
        self.assertTrue(self.groups.requires_auth)
        self.assertEqual(self.groups.url, "/api/household_camera/source_groups")
        self.user.is_admin = False
        self.uri = "rtsp://user:secret@camera.invalid/main?channel=1"
        self.lookup = AsyncMock(return_value=self.uri)
        patcher = patch.object(camera, "async_get_stream_source", self.lookup)
        patcher.start()
        self.addCleanup(patcher.stop)

    def request(self, ids):
        return Request(user=self.user, input={"entityIds": ids})

    async def test_only_full_uri_matches_on_the_same_device_and_no_video_or_urls(self):
        a, b, c, d, e, f = self.ids[:6]
        self.entries[b].device_id = self.entries[d].device_id = "two"
        self.lookup.side_effect = [self.uri, self.uri, self.uri + "0", self.uri,
                                   self.uri.replace("secret", "other"), self.uri]
        result = await self.groups.post(self.request(self.ids[:6]))
        self.assertEqual(result, {"groups": [[a, f], [b, d]]})
        self.assertFalse(self.video.pool.feeds)
        self.hass.async_create_background_task.assert_not_called()
        self.hass.store.async_save.assert_not_awaited()

    async def test_invalid_id_list_or_inactive_user_cannot_trigger_lookups(self):
        a, b = self.ids[:2]
        for ids in [None, a, [], [a], self.ids + ["camera.extra"], [a, a], [a, {}],
                    [a, "camera.*"], [a, "sensor.x"], [a, b + "\n"], [a, "camera." + "x" * 249]]:
            with self.subTest(ids=ids), self.assertRaises(ValueError):
                await self.groups.post(self.request(ids))
        request = self.request([a, b])
        request["input"]["uri"] = self.uri
        with self.assertRaises(ValueError):
            await self.groups.post(request)
        self.user.is_active = False
        with self.assertRaises(PermissionError):
            await self.groups.post(self.request([a, b]))
        self.lookup.assert_not_awaited()

    async def test_inaccessible_unavailable_non_onvif_and_lone_sources_are_not_queried(self):
        a, b, c, d, e, f, g, h = self.ids[:8]
        self.user.permissions.check_entity.side_effect = lambda eid, _: eid != c
        self.hass.states.get = lambda eid: NS(state="off" if eid == d else "idle")
        self.entries[e].platform = "ecovacs_live"
        self.entries[f].disabled_by = "user"
        self.entries[g].device_id = "other"
        self.entries[h].device_id = None
        result = await self.groups.post(self.request(self.ids[:8]))
        self.assertEqual(result, {"groups": [[a, b]]})
        self.assertEqual([call.args[1] for call in self.lookup.await_args_list], [a, b])

    async def test_recheck_access_device_availability_and_identity_after_last_lookup(self):
        a, b, c, d, e, f = self.ids[:6]

        async def lookup(_, eid):
            if eid == f:
                self.user.permissions.check_entity.side_effect = lambda item, _: item != a
                self.entries[b].id = "replacement"
                self.entries[c].device_id = "changed"
                self.hass.states.get = lambda item: NS(state="unavailable" if item == d else "idle")
            return self.uri

        self.lookup.side_effect = lookup
        result = await self.groups.post(self.request(self.ids[:6]))
        self.assertEqual(result, {"groups": [[e, f]]})

    async def test_timeout_and_failed_or_invalid_urls_leave_other_matches_intact(self):
        async def lookup(_, eid):
            if eid == self.ids[0]:
                await asyncio.Event().wait()
            if eid == self.ids[1]:
                raise RuntimeError(self.uri)
            return dict.fromkeys(self.ids[2:4], "https://invalid").get(eid, self.uri)

        self.lookup.side_effect = lookup
        with patch.object(camera, "asyncio", NS(gather=asyncio.gather, timeout=lambda _: asyncio.timeout(0.02))):
            result = await self.groups.post(self.request(self.ids))
        self.assertEqual(result, {"groups": [self.ids[4:]]})


class Policies(CameraViews):
    def request(self, mode):
        return Request(user=self.user, input={"entityId": ENTITY, "mode": mode})

    def test_only_exact_camera_ids_and_registry_ids_are_accepted(self):
        self.assertEqual(camera.validate_profiles(PROFILES), PROFILES)
        for invalid in [None, [], "*", {"*": SOURCE}, {"camera.*": SOURCE}, {"light.test": SOURCE},
                        {ENTITY: "resident"}, {ENTITY: True}, {ENTITY: "1" * 31}, {ENTITY: "a" * 32 + "\n"}]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                camera.validate_profiles(invalid)

    async def test_first_boot_selects_only_matching_enabled_onvif_and_never_starts_video(self):
        profiles = dict(PROFILES)
        for key, entry in [
            ("disabled", NS(platform="onvif", disabled_by="user", id=SOURCE)),
            ("robot", NS(platform="ecovacs_live", disabled_by=None, id=SOURCE)),
            ("changed", NS(platform="onvif", disabled_by=None, id="b" * 32)),
            ("legacy", NS(platform="onvif", disabled_by=None, unique_id=SOURCE)),
            ("missing", None),
        ]:
            profiles["camera." + key] = SOURCE
            self.entries["camera." + key] = entry
        policy = await self.boot(profiles)
        self.assertEqual(self.saved, {ENTITY: {"origin": "yaml", "mode": "smart", "source": SOURCE}})
        self.assertEqual(policy.pool.modes, {ENTITY: ("smart", SOURCE)})
        self.assertFalse(policy.pool.feeds)
        self.hass.async_create_background_task.assert_not_called()
        self.hass.auth.async_get_user.assert_not_awaited()

    async def test_no_configuration_makes_no_store_and_existing_empty_store_is_respected(self):
        self.assertFalse((await self.boot({})).pool.modes)
        self.assertIsNone(self.saved)
        self.saved = {}
        self.assertFalse((await self.boot()).pool.modes)
        self.hass.store.async_save.assert_not_awaited()

    async def test_admin_eco_is_sticky_even_with_initial_configuration_present(self):
        policy = await self.boot()
        await policy.post(self.request("eco"))
        self.assertEqual(self.saved, {})
        self.assertFalse((await self.boot()).pool.modes)
        self.assertEqual(self.hass.store.async_save.await_count, 2)

    async def test_removing_yaml_or_reusing_the_entity_id_revokes_only_the_yaml_policy(self):
        for profiles, source in [({}, SOURCE), ({ENTITY: "c" * 32}, SOURCE), (PROFILES, "c" * 32)]:
            self.entries[ENTITY].id = SOURCE
            self.saved = None
            await self.boot()
            self.entries[ENTITY].id = source
            policy = await self.boot(profiles)
            self.assertEqual(self.saved, {})
            self.assertFalse(policy.pool.modes)
            self.assertFalse(policy.pool.feeds)

    async def test_yaml_never_elevates_to_resident_or_bypasses_view_permissions(self):
        policy = await self.boot()
        self.user.permissions.check_entity.return_value = False
        self.assertEqual((await policy.get(self.request("smart")))["cameras"], [])
        with self.assertRaises(PermissionError):
            await self.video.get(self.request("smart"), ENTITY)
        with self.assertRaises(PermissionError):
            await policy.post(self.request("resident"))
        self.saved[ENTITY]["mode"] = "resident"
        self.assertFalse((await self.boot()).pool.modes)
        self.hass.async_create_background_task.assert_not_called()

    async def test_explicit_admin_choice_replaces_yaml_and_still_tracks_admin_rights(self):
        policy = await self.boot()
        await policy.post(self.request("smart"))
        self.assertEqual(self.saved, {ENTITY: {"admin": "admin", "source": SOURCE, "mode": "smart"}})
        self.assertEqual((await self.boot({})).pool.modes, {ENTITY: ("smart", SOURCE)})
        self.user.is_admin = False
        self.assertFalse((await self.boot()).pool.modes)
        self.assertEqual(self.saved, {})


if __name__ == "__main__":
    main()
