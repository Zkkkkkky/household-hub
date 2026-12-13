"""Offline checks of the Ecovacs entity and its Open Platform requests."""

from enum import StrEnum
from pathlib import Path
import sys
from types import SimpleNamespace as NS
from unittest import IsolatedAsyncioTestCase, main
from unittest.mock import AsyncMock, MagicMock, Mock, patch


class _Entity:
    def __init__(self, coordinator):
        self.coordinator = coordinator


class _Error(Exception):
    pass


def _load_integration():
    """Use the real integration without installing HA, aiohttp or opening a socket."""
    components = Path(__file__).resolve().parents[1] / "custom_components"
    activity = StrEnum("Activity", "IDLE DOCKED CLEANING PAUSED RETURNING")
    with patch.object(sys, "path", [str(components), *sys.path]), patch.dict(sys.modules, {
        "aiohttp": NS(ClientError=OSError, ClientSession=object, ClientTimeout=dict),
        "homeassistant.config_entries": NS(ConfigEntry=dict),
        "homeassistant.const": NS(Platform=NS(VACUUM="vacuum")),
        "homeassistant.core": NS(HomeAssistant=object),
        "homeassistant.exceptions": NS(ConfigEntryAuthFailed=_Error, HomeAssistantError=_Error),
        "homeassistant.components.vacuum": NS(
            StateVacuumEntity=object, VacuumActivity=activity,
            VacuumEntityFeature=NS(STATE=4096, START=8192, PAUSE=4, STOP=8, RETURN_HOME=16),
        ),
        "homeassistant.helpers.aiohttp_client": NS(async_get_clientsession=Mock()),
        "homeassistant.helpers.device_registry": NS(DeviceInfo=dict),
        "homeassistant.helpers.entity_platform": NS(AddConfigEntryEntitiesCallback=object),
        "homeassistant.helpers.update_coordinator": NS(
            CoordinatorEntity=_Entity, DataUpdateCoordinator=dict, UpdateFailed=_Error,
        ),
    }):
        from household_ecovacs import EcovacsRuntime, api, vacuum
        return EcovacsRuntime, api, vacuum


EcovacsRuntime, api, vacuum = _load_integration()
ROBOT = api.Robot("Bot", "Test")
LIST = {"code": 0, "data": [{"nick": "Bot", "deviceName": "Test"}]}


def _reply(payload, status=200):
    response = MagicMock()
    response.__aenter__.return_value = NS(status=status, json=AsyncMock(return_value=payload))
    return response


class ControlTests(IsolatedAsyncioTestCase):
    def setUp(self):
        self.session = Mock()
        self.client = api.EcovacsApi(self.session, "test-key", None)
        self.coordinator = NS(data=api.RobotState("idle", 40), async_request_refresh=AsyncMock())
        self.entry = NS(
            entry_id="test", data={"nickname": ROBOT.nickname, "model": ROBOT.model},
            runtime_data=EcovacsRuntime(self.client, ROBOT, self.coordinator),
            async_start_reauth=Mock(),
        )
        self.entity = vacuum.EcovacsVacuum(self.entry)
        self.entity.hass = object()

    async def test_ha_actions_send_one_write_then_request_actual_state(self):
        self.assertEqual(self.entity._attr_supported_features, 12316)
        for activity, method, cmd, data in (
            ("docked", "start", "Clean", {"act": "s", "type": "auto", "workMode": 0}),
            ("paused", "start", "Clean", {"act": "r"}),
            ("cleaning", "pause", "Clean", {"act": "p"}),
            ("paused", "stop", "Clean", {"act": "h"}),
            ("returning", "stop", "Charge", {"act": "stopGo"}),
            ("idle", "return_to_base", "Charge", {"act": "go"}),
        ):
            with self.subTest(method=method, activity=activity):
                self.coordinator.data = api.RobotState(activity, 40)
                self.coordinator.async_request_refresh.reset_mock()
                self.session.post.reset_mock()
                ack = {"errno": "0"} if cmd == "Clean" else {"code": 0}
                self.session.post.side_effect = [
                    _reply(LIST), _reply({"code": 0, "data": {"ctl": {"data": ack}}}),
                ]
                await getattr(self.entity, "async_" + method)()
                discovery, write = self.session.post.call_args_list
                self.assertTrue(discovery.args[0].endswith("/deviceList"))
                self.assertEqual(write.args[0], "https://open.ecovacs.cn/robot/skill/ctl")
                self.assertIs(write.kwargs["ssl"], True)
                self.assertIs(write.kwargs["allow_redirects"], False)
                self.assertEqual(write.kwargs["json"], {
                    "ak": "test-key", "nickName": "Bot", "ctl": {"cmd": cmd, "data": data},
                })
                self.coordinator.async_request_refresh.assert_awaited_once()
                self.assertEqual(self.entity.activity, activity)

    async def test_unknown_command_or_ambiguous_target_cannot_trigger_a_write(self):
        with self.assertRaises(api.EcovacsApiError):
            await self.client.control(ROBOT, "toggle")
        self.session.post.assert_not_called()
        for rows in ([], [{"nick": "Bot", "deviceName": "Other"}],
                     [*LIST["data"], {"name": "my-BOT-2"}]):
            self.session.post.reset_mock()
            self.session.post.side_effect = [_reply({"code": 0, "data": rows})]
            with self.assertRaises(_Error):
                await self.entity.async_start()
            self.session.post.assert_called_once()
        self.coordinator.async_request_refresh.assert_not_awaited()

    async def test_rejections_missing_ack_and_timeout_do_not_replay(self):
        for result in (
            None, {}, {"code": False}, {"ret": "fail", "errno": 0},
            {"errno": 5009, "code": 0}, {"code": 100, "errno": 0},
            {"resp": {"body": {"data": {"errno": 10}}}},
            {"ret": "fail", "ctl": {"data": {"code": 0}}}, TimeoutError(),
        ):
            with self.subTest(result=result):
                self.session.post.reset_mock()
                self.session.post.side_effect = [
                    _reply(LIST),
                    result if isinstance(result, Exception) else _reply({"code": 0, "data": result}),
                ]
                with self.assertRaises(_Error) as caught:
                    await self.entity.async_pause()
                self.assertNotIn("test-key", str(caught.exception))
                self.assertEqual(self.session.post.call_count, 2)
                self.coordinator.async_request_refresh.assert_not_awaited()

    async def test_busy_and_authentication_failure(self):
        async with self.entity._control_lock:
            with self.assertRaises(_Error):
                await self.entity.async_start()
        self.session.post.assert_not_called()
        self.session.post.return_value = _reply({}, status=401)
        with self.assertRaises(_Error):
            await self.entity.async_start()
        self.entry.async_start_reauth.assert_called_once_with(self.entity.hass)
        self.session.post.assert_called_once()

    async def test_polling_remains_read_only_and_preserves_diagnostics(self):
        self.session.post.side_effect = [
            _reply(LIST),
            _reply({"code": 0, "data": {"ret": "fail", "errno": "5009"}}),
            _reply({"code": 0, "data": {"power": 62}}),
        ]
        state = await self.client.read_state(ROBOT)
        self.assertEqual(state, api.RobotState(None, 62, (api.CommandError("GetWorkState", 5009),)))
        commands = [call.kwargs["json"]["ctl"]["cmd"] for call in self.session.post.call_args_list[1:]]
        self.assertEqual(commands, ["GetWorkState", "GetBatteryInfo"])

    async def test_legacy_charging_report_reaches_ha_without_losing_the_battery(self):
        self.session.post.side_effect = [
            _reply(LIST),
            _reply({"code": 0, "data": {"code": 0, "data": {"ctl": {"data": {
                "ret": "ok", "cleanSt": "h", "chargeSt": "charging", "stationSt": "i",
            }}}}}),
            _reply({"code": 0, "data": {"code": 0, "data": {"ctl": {"data": {
                "ret": "ok", "power": 64,
            }}}}}),
        ]
        self.coordinator.data = await self.client.read_state(ROBOT)
        self.coordinator.last_update_success = True
        self.assertIs(self.entity.activity, vacuum.VacuumActivity.DOCKED)
        self.assertEqual(self.entity.extra_state_attributes, {
            "battery_level": 64, "charging": True, "vendor_api_errors": [],
        })
        self.coordinator.last_update_success = False
        self.assertNotIn("charging", self.entity.extra_state_attributes)

    async def test_only_explicit_charging_reports_set_the_charging_attribute(self):
        self.coordinator.last_update_success = True
        for work, expected, charging in (
            ({"stationState": {"state": "charging"}}, "docked", True),
            ({"stationState": {"state": "charged"}}, "docked", False),
            ({"stationState": {"state": "docked"}}, "docked", False),
            ({"stationState": {"state": "goCharging"}, "chargeSt": "charging"}, "returning", False),
            ({"robotState": {"state": "cleaning"}, "chargeSt": "charging"}, "cleaning", False),
            ({"chargeSt": "sc"}, "docked", False),
            ({"chargeSt": "wc", "cleanSt": "h"}, None, False),
            ({"chargeSt": "g"}, "returning", False),
            ({"chargeSt": "gp"}, "paused", False),
            ({"cleanSt": "h"}, "idle", False),
            ({}, None, False),
        ):
            with self.subTest(work=work):
                self.session.post.side_effect = [
                    _reply(LIST), _reply({"code": 0, "data": work}),
                    _reply({"code": 0, "data": {"power": 64}}),
                ]
                self.coordinator.data = await self.client.read_state(ROBOT)
                self.assertEqual(self.entity.activity, expected)
                self.assertEqual(self.entity.extra_state_attributes.get("charging", False), charging)


if __name__ == "__main__":
    main()
