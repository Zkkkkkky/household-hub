"""Offline contract tests for the independent Philips Water Health worker."""

from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import AsyncMock, MagicMock, patch


def load_worker():
    with patch.dict(sys.modules, {"aiohttp": MagicMock(), "yarl": MagicMock()}), \
            patch.object(sys, "path", [str(Path(__file__).resolve().parent), *sys.path]):
        import philips_water
        from shadow import ShadowState

        return philips_water, ShadowState


worker, State = load_worker()
key = sha256(b"test-id").hexdigest()
sms = {"op": "sms", "phone": "10000000000"}
login = {**sms, "op": "login", "code": "123456"}
discover = {"op": "discover", "token": "fixture-token"}
read = {**discover, "op": "read", "fingerprint": key}
write = {**read, "op": "write", "preset": {"temperatureC": 45, "volumeMl": 300}}


class WaterTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.row = {
            "device": {"id": "test-id"},
            "product": {"category": "WaterDispenser", "modelName": "sample"},
            "deviceNickname": "测试饮水机", "online": True,
            "showAttributes": [
                {"id": "SetTemp", "valueMapping": {
                    "1": "常温", "2": "55℃", "3": "45 °C", "4": "ice", "5": "101℃",
                    "6": "80℃", "006": "85℃", "7": "75℃", "8": "75℃",
                }},
                {"id": "SetOutlet", "valueMapping": {"1": "200 mL", "2": "300 mL", "3": "0 mL"}},
            ],
        }
        self.rows = [self.row]
        self.api = AsyncMock()
        self.api.async_verify_sms.return_value = "fixture-token"
        self.api._request.return_value = [{"devices": self.rows}]
        self.api.async_get_telemetry.return_value = {"total_water": 22.5, "average_tds": 0}
        self.api.async_get_shadow_connection.return_value = ("broker", "client")
        self.connect = MagicMock()
        self.shadow = self.connect.return_value.__aenter__.return_value
        self.before = State(
            {"SetTemp": "1", "SetOutlet": 1, "TDS": "0", "PC5in1FilterLife": "95"},
            {"SetTemp": 60, "SetOutlet": 65, "PC5in1FilterLife": 70}, 10, 100,
        )
        self.after = State({"SetTemp": 3, "SetOutlet": 2}, {"SetTemp": 101, "SetOutlet": 102}, 11, 103)
        self.shadow.async_read = AsyncMock(return_value=self.before)

        async def apply(changes):
            self.shadow.async_read.return_value = State(
                {**self.before.reported, **changes},
                {**self.before.timestamps, **{field: 101 for field in changes}}, 11, 102,
            )

        self.shadow.async_publish_preset = AsyncMock(side_effect=apply)

    async def call(self, request):
        return await worker.execute(request, self.api, self.connect)

    async def test_sms_login_and_rediscovery(self):
        self.assertEqual(await self.call(sms), {"sent": True})
        self.api._request.assert_not_awaited()
        self.api.async_verify_sms.assert_not_awaited()
        self.rows.append({"device": {"id": "other"}, "product": {"category": "Other"}})
        devices = [{"fingerprint": key, "name": "测试饮水机", "model": "sample"}]
        self.assertEqual(await self.call(login), {"devices": devices, "token": "fixture-token"})
        self.assertEqual(await self.call(discover), {"devices": devices})
        self.api.async_request_sms.assert_awaited_once_with("+8610000000000")
        self.api.async_verify_sms.assert_awaited_once_with("+8610000000000", "123456")
        self.connect.assert_not_called()
        self.api.async_get_telemetry.assert_not_awaited()

    async def test_bad_input_never_accesses_cloud(self):
        for request in [
            None, [], {}, {"op": "pour"}, {**sms, "phone": "123"}, {**sms, "other": True},
            {**login, "code": 123456}, {**login, "code": "999９９９"},
            {**read, "token": "line\nbreak"}, {**read, "token": "x" * 8193},
            {**read, "fingerprint": "test-id"}, {**read, "preset": {}},
            *({**write, "preset": preset} for preset in [
                {}, [], {"pour": True}, {"temperatureC": 45, "temperatureMode": "ambient"},
                {"temperatureMode": "常温"}, {"temperatureC": True}, {"temperatureC": 101},
                {"volumeMl": False}, {"volumeMl": "200"}, {"volumeMl": 0},
            ]),
        ]:
            with self.assertRaises(worker.Refusal):
                await self.call(request)
        self.assertFalse(self.api.mock_calls)

    async def test_vendor_auth_failures_have_distinct_codes(self):
        self.api.async_request_sms.side_effect = worker.PhilipsWaterAuthError()
        self.api.async_verify_sms.side_effect = worker.PhilipsWaterAuthError()
        for request, expected in [(sms, "sms_rejected"), (login, "invalid_code")]:
            with self.assertRaisesRegex(worker.Refusal, f"^{expected}$"):
                await self.call(request)
        self.api._request.assert_not_awaited()
        self.api.async_get_telemetry.side_effect = worker.PhilipsWaterAuthError()
        with self.assertRaises(worker.PhilipsWaterAuthError):
            await self.call(write)
        self.connect.assert_not_called()

    async def test_no_ambiguous_or_name_based_binding(self):
        with self.assertRaisesRegex(worker.Refusal, "^missing$"):
            await self.call({**write, "fingerprint": "a" * 64})
        self.rows.append(self.row.copy())
        for request in [discover, login, read, write]:
            with self.assertRaisesRegex(worker.Refusal, "^ambiguous$"):
                await self.call(request)
        self.connect.assert_not_called()

    async def test_all_readings_preserve_zero_and_device_timestamps(self):
        self.assertEqual(await self.call(read), {
            "online": True,
            "readings": {
                "total_water": {"value": 22.5, "reportedAt": None},
                "average_tds": {"value": 0, "reportedAt": None},
                "preset_temperature": {
                    "value": "常温", "options": [45, 55, "常温", "冰水"],
                    "reportedAt": "1970-01-01T00:01:00+00:00",
                },
                "preset_volume": {
                    "value": 200, "options": [200, 300], "reportedAt": "1970-01-01T00:01:05+00:00",
                },
                "purified_tds": {"value": 0, "reportedAt": None},
                "filter_life": {"value": 95, "reportedAt": "1970-01-01T00:01:10+00:00"},
            },
        })
        self.api.async_get_telemetry.assert_awaited_once_with("fixture-token", "test-id", "WaterDispenser")
        self.connect.assert_called_once_with("broker", "client", "test-id")
        self.shadow.async_publish_preset.assert_not_awaited()

    async def test_bad_measurements_do_not_create_values_or_timestamps(self):
        self.shadow.async_read.return_value = State(
            {"SetTemp": 6, "SetOutlet": "1", "TDS": "NaN", "PC5in1FilterLife": 105},
            {"SetTemp": 200, "SetOutlet": 2**100, "TDS": 100, "PC5in1FilterLife": 150}, 1, 1,
        )
        readings = (await self.call(read))["readings"]
        for field in ["preset_temperature", "purified_tds", "filter_life"]:
            self.assertIsNone(readings[field]["value"])
            self.assertIsNone(readings[field]["reportedAt"])
        self.assertEqual(readings["preset_volume"]["value"], 200)
        self.assertIsNone(readings["preset_volume"]["reportedAt"])

    async def test_partial_results_preserve_healthy_source_but_never_hide_expiry(self):
        self.api.async_get_telemetry.side_effect = worker.PhilipsWaterApiError()
        readings = (await self.call(read))["readings"]
        self.assertIsNone(readings["total_water"]["value"])
        self.assertEqual(readings["filter_life"]["value"], 95)
        self.shadow.async_read.side_effect = TimeoutError()
        with self.assertRaisesRegex(worker.Refusal, "^unavailable$"):
            await self.call(read)
        self.api.async_get_telemetry.side_effect = None
        readings = (await self.call(read))["readings"]
        self.assertEqual(readings["total_water"]["value"], 22.5)
        self.assertIsNone(readings["filter_life"]["value"])
        self.api.async_get_shadow_connection.side_effect = worker.PhilipsWaterAuthError()
        with self.assertRaises(worker.PhilipsWaterAuthError):
            await self.call(read)

    async def test_offline_last_report_is_read_only(self):
        self.row["online"] = False
        result = await self.call(read)
        self.assertFalse(result["online"])
        self.assertEqual(result["readings"]["preset_temperature"]["value"], "常温")
        with self.assertRaisesRegex(worker.Refusal, "^offline$"):
            await self.call(write)
        self.shadow.async_publish_preset.assert_not_awaited()

    async def test_statistics_only_models_never_publish(self):
        for category in ["WaterPurifier", "WaterPurifierPro"]:
            self.row["product"]["category"] = category
            readings = (await self.call(read))["readings"]
            self.assertEqual(readings["total_water"]["value"], 22.5)
            self.assertEqual(readings["preset_volume"]["options"], [])
            with self.assertRaisesRegex(worker.Refusal, "^unsupported$"):
                await self.call(write)
        self.connect.assert_not_called()

    async def test_combined_update_has_one_publish_and_versioned_readback(self):
        self.shadow.async_read.side_effect = [self.before, self.before, self.after]
        with patch.object(worker.asyncio, "sleep", new=AsyncMock()):
            result = await self.call(write)
        self.assertEqual(result["status"], "updated")
        self.assertEqual(result["readings"]["preset_temperature"]["value"], 45)
        self.assertEqual(result["readings"]["preset_volume"]["value"], 300)
        self.assertIsNone(result["readings"]["filter_life"]["value"])
        self.shadow.async_publish_preset.assert_awaited_once_with({"SetTemp": 3, "SetOutlet": 2})
        self.assertEqual(self.shadow.async_read.await_count, 3)

    async def test_modes_and_noop_only_write_changed_fields(self):
        self.assertEqual((await self.call({
            **write, "preset": {"temperatureMode": "ambient", "volumeMl": 200},
        }))["status"], "already_set")
        self.shadow.async_publish_preset.assert_not_awaited()
        result = await self.call({**write, "preset": {"temperatureMode": "ice", "volumeMl": 200}})
        self.assertEqual(result["status"], "updated")
        self.assertEqual(result["readings"]["preset_temperature"]["value"], "冰水")
        self.shadow.async_publish_preset.assert_awaited_once_with({"SetTemp": 4})

    async def test_busy_invalid_state_and_unsupported_settings_never_publish(self):
        for value in [75, 80, 90]:
            with self.assertRaisesRegex(worker.Refusal, "^unsupported$"):
                await self.call({**write, "preset": {"temperatureC": value, "volumeMl": 300}})
        self.connect.assert_not_called()
        for state in [
            State({**self.before.reported, "Status": "3"}, {}, 10, 100),
            State({**self.before.reported, "Status": 4}, {}, 10, 100),
            State({**self.before.reported, "SetTemp": 6}, {}, 10, 100),
            State(self.before.reported, {}, None, 100),
            State(self.before.reported, {}, 10, None),
        ]:
            self.shadow.async_read.return_value = state
            with self.assertRaises(worker.Refusal):
                await self.call(write)
        self.shadow.async_publish_preset.assert_not_awaited()

    async def test_slow_ice_to_hot_report_is_confirmed_without_republishing(self):
        ice = State({**self.before.reported, "SetTemp": "4"}, self.before.timestamps, 10, 100)
        hot = State({**ice.reported, "SetTemp": 2}, {**ice.timestamps, "SetTemp": 106}, 12, 107)
        self.shadow.async_read.side_effect = [ice, ice, ice, ice, ice, hot]
        with patch.object(worker.asyncio, "sleep", new=AsyncMock()) as wait:
            result = await self.call({**write, "preset": {"temperatureC": 55}})
        elapsed = sum(call.args[0] for call in wait.await_args_list)
        self.assertTrue(6 <= elapsed <= 8)
        self.assertEqual(result["status"], "updated")
        self.assertEqual(result["readings"]["preset_temperature"]["value"], 55)
        self.shadow.async_publish_preset.assert_awaited_once_with({"SetTemp": 2})

    async def test_pending_options_are_distinct_from_actual_values_and_times(self):
        self.shadow.async_read.return_value = State(
            {**self.before.reported, "SetTemp": "4"}, self.before.timestamps, 10, 100,
            pending_presets={"SetTemp": 1, "SetOutlet": 2},
        )
        readings = (await self.call(read))["readings"]
        self.assertEqual(readings["preset_temperature"], {
            "value": "冰水", "options": [45, 55, "常温", "冰水"], "pending": "常温",
            "reportedAt": "1970-01-01T00:01:00+00:00",
        })
        self.assertEqual(readings["preset_volume"]["value"], 200)
        self.assertEqual(readings["preset_volume"]["pending"], 300)
        for actual, pending in [(None, "2"), (1, "1"), (1, "99"), (1, True), (1, "6")]:
            self.shadow.async_read.return_value = State(
                {"SetTemp": actual}, {}, 10, 100, pending_presets={"SetTemp": pending},
            )
            self.assertNotIn("pending", (await self.call(read))["readings"]["preset_temperature"])

    async def test_queued_or_conflicting_preset_blocks_whole_request_but_not_a_new_target(self):
        self.shadow.async_read.return_value = State(
            self.before.reported, self.before.timestamps, 11, 101, pending_presets={"SetTemp": 3},
        )
        for preset in [{"temperatureC": 45}, {"temperatureMode": "ambient"}, write["preset"]]:
            result = await self.call({**write, "preset": preset})
            self.assertEqual(result["status"], "unconfirmed")
            self.assertEqual(result["readings"]["preset_temperature"]["value"], "常温")
            self.assertEqual(result["readings"]["preset_temperature"]["pending"], 45)
            self.assertEqual(result["readings"]["preset_volume"]["value"], 200)
        self.shadow.async_publish_preset.assert_not_awaited()
        self.shadow.async_read.side_effect = [
            self.shadow.async_read.return_value, State({"SetTemp": 2}, {"SetTemp": 102}, 12, 103),
        ]
        result = await self.call({**write, "preset": {"temperatureC": 55}})
        self.assertEqual(result["status"], "updated")
        self.shadow.async_publish_preset.assert_awaited_once_with({"SetTemp": 2})

    async def test_no_retry_after_rejection(self):
        self.shadow.async_publish_preset.side_effect = worker.PhilipsWaterShadowRejected()
        with self.assertRaisesRegex(worker.Refusal, "^rejected$"):
            await self.call(write)
        self.shadow.async_publish_preset.assert_awaited_once()

    async def test_lost_receipt_preserves_before_sample_without_assuming_success(self):
        expected = await self.call(read)
        self.shadow.async_publish_preset.side_effect = TimeoutError("private")
        result = await self.call(write)
        self.assertEqual(result, {**expected, "status": "unconfirmed"})
        self.shadow.async_publish_preset.assert_awaited_once()

    async def test_failed_get_returns_latest_observation_without_false_confirmation(self):
        partial = State(
            reported={**self.before.reported, "SetOutlet": 2}, version=12, timestamp=103,
            timestamps={**self.before.timestamps, "SetOutlet": 102}, pending_presets={"SetTemp": 3},
        )
        # A subsequent stale response happens to match the request, but its
        # version predates the most recent report and must not confirm it.
        self.shadow.async_read.side_effect = [self.before, partial, self.after, TimeoutError()]
        with patch.object(worker.asyncio, "sleep", new=AsyncMock()):
            result = await self.call(write)
        self.assertEqual(result["status"], "unconfirmed")
        self.assertEqual(result["readings"]["preset_volume"]["value"], 300)
        self.assertEqual(result["readings"]["preset_temperature"]["value"], "常温")
        self.assertEqual(result["readings"]["preset_temperature"]["pending"], 45)
        self.assertTrue(all(reading["value"] is not None for reading in result["readings"].values()))
        self.shadow.async_publish_preset.assert_awaited_once()

    async def test_response_deadline_does_not_discard_the_last_sample(self):
        expected = await self.call(read)
        with patch.object(worker, "_READBACK_TIMEOUT", 0):
            result = await self.call(write)
        self.assertEqual(result, {**expected, "status": "unconfirmed"})
        self.shadow.async_publish_preset.assert_awaited_once()

    async def test_partial_or_stale_confirmation_never_republishes(self):
        for reply in [
            State(self.after.reported, self.after.timestamps, 10, 103),
            State(self.after.reported, {"SetTemp": 99, "SetOutlet": 102}, 11, 103),
            State({"SetTemp": 1, "SetOutlet": 2}, self.after.timestamps, 11, 103),
            State(self.after.reported, {}, 11, 103),
            State(self.after.reported, self.after.timestamps, 11, 103, pending_presets={"SetTemp": 4}),
            TimeoutError(),
        ]:
            self.shadow.async_publish_preset.reset_mock()
            self.shadow.async_read.side_effect = [self.before] + [reply] * len(worker._READBACK_DELAYS)
            with patch.object(worker.asyncio, "sleep", new=AsyncMock()):
                result = await self.call(write)
            self.assertEqual(result["status"], "unconfirmed")
            self.assertEqual(result["readings"]["total_water"]["value"], 22.5)
            self.shadow.async_publish_preset.assert_awaited_once()


class StdioTests(unittest.TestCase):
    def test_invalid_json_or_vendor_failures_never_disclose_credentials(self):
        for request, error, expected in [
            (b"not-json", None, "invalid"), (b" " * 65537, None, "invalid"),
            (read, worker.PhilipsWaterAuthError("private"), "credentials"),
            (read, RuntimeError("private"), "unavailable"),
            (write, RuntimeError("private"), "unconfirmed"),
        ]:
            raw = request if isinstance(request, bytes) else json.dumps(request).encode()
            with patch.object(worker.sys, "stdin", buffer=BytesIO(raw)), \
                    patch.object(worker, "run", side_effect=error) as run:
                self.assertEqual(worker.main(), {"error": expected})
                if error is None:
                    run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
