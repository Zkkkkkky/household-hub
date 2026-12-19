"""Offline Philips tests. Run with python -B -m unittest discover -s home-assistant/tests."""

from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, MagicMock, Mock, patch


class _Coordinator:
    def __class_getitem__(cls, _item):
        return cls

    def __init__(self, *args, **kwargs):
        self.data = None
        self.last_update_success = False
        self.async_set_updated_data = Mock()


def _load_modules():
    """Isolate HA registration and external libraries from the offline test run."""
    components = Path(__file__).resolve().parents[1] / "custom_components"
    dependencies = {
        name: MagicMock() for name in (
            "aiohttp", "yarl", "voluptuous", "homeassistant.auth.permissions.const",
            "homeassistant.config_entries", "homeassistant.core", "homeassistant.helpers",
            "homeassistant.exceptions", "homeassistant.helpers.aiohttp_client",
            "homeassistant.components.sensor", "homeassistant.const",
            "homeassistant.helpers.device_registry", "homeassistant.helpers.entity_platform",
            "homeassistant.helpers.update_coordinator",
        )
    }
    dependencies["homeassistant.core"].callback = lambda fn: fn
    dependencies["homeassistant.components.sensor"].SensorEntity = object
    dependencies["homeassistant.components.sensor"].SensorEntityDescription = SimpleNamespace
    coordinator = dependencies["homeassistant.helpers.update_coordinator"]
    coordinator.DataUpdateCoordinator = _Coordinator
    coordinator.CoordinatorEntity = SimpleNamespace
    with patch.object(sys, "path", [str(components), *sys.path]), patch.dict(sys.modules, dependencies):
        import household_philips_water as water
        from household_philips_water import api, preset, reported, sensor, shadow

        return water, api, preset, reported, sensor, shadow


water, api, preset, reported, sensor, shadow = _load_modules()


def _sensor(readings, key):
    entity = sensor.PhilipsWaterReportedSensor.__new__(sensor.PhilipsWaterReportedSensor)
    entity.coordinator = SimpleNamespace(data=readings)
    entity.entity_description = SimpleNamespace(key=key)
    return entity


class PresetTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.options = api._preset_options({"showAttributes": [
            {"id": "SetTemp", "valueMapping": {
                "11": "55℃", "12": "常温", "13": "45 °C", "14": "ice", "15": "200℃",
                "16": "80℃", "016": "85℃", "17": "75℃", "18": "75℃",
            }},
            {"id": "SetOutlet", "valueMapping": {"11": "300 mL", "12": "200 mL", "13": "0 mL"}},
        ]})
        self.before = shadow.ShadowState(
            {"SetTemp": "12", "SetOutlet": 11, "TDS": 0},
            {"SetTemp": 155, "SetOutlet": 160}, version=3, timestamp=165,
        )

    async def test_pending_presets_keep_cloud_targets_separate_from_device_reports(self):
        client = shadow.PhilipsWaterShadow.__new__(shadow.PhilipsWaterShadow)
        target = {"SetTemp": 12, "SetOutlet": 11, "CommandType": "app", "EnduserId": "private"}
        response = {
            "state": {"reported": {"SetTemp": 14, "SetOutlet": 12}, "desired": target, "delta": target},
            "metadata": {
                "reported": {"SetTemp": {"timestamp": 100}, "SetOutlet": {"timestamp": 110}},
                "desired": {"SetTemp": {"timestamp": 105}, "SetOutlet": {"timestamp": 105}},
            },
        }
        client._request = AsyncMock(return_value=response)
        state = await client.async_read()
        self.assertEqual(state.reported["SetTemp"], 14)
        self.assertEqual(state.timestamps["SetTemp"], 100)
        self.assertEqual(state.pending_presets, {"SetTemp": 12})
        for delta in ({}, {"SetTemp": 13}, {"SetTemp": True}):
            response["state"]["delta"] = delta
            self.assertEqual((await client.async_read()).pending_presets, {})
        response["state"]["delta"] = target
        response["state"]["reported"]["SetTemp"] = "12"
        self.assertEqual((await client.async_read()).pending_presets, {})
        self.assertTrue(all(call.args == ("get",) for call in client._request.await_args_list))

    def test_model_choices_are_sorted_unambiguous_and_scoped(self):
        readings = reported._readings(self.before, self.options)
        temp = _sensor(readings, "preset_temperature")
        self.assertEqual(temp.native_value, "常温")
        self.assertEqual(temp.extra_state_attributes, {
            "device_measurement": True,
            "device_reported_at": "1970-01-01T00:02:35+00:00",
            "available_temperature_c": [45, 55],
            "available_temperature_modes": ["ambient", "ice"],
        })
        volume = _sensor(readings, "preset_volume")
        self.assertEqual(volume.native_value, 300)
        self.assertEqual(volume.extra_state_attributes["available_volume_ml"], [200, 300])
        tds = _sensor(readings, "purified_tds")
        self.assertEqual(tds.native_value, 0)
        self.assertEqual(tds.extra_state_attributes, {"device_measurement": True})

    def test_no_assumed_values_or_measurement_time(self):
        state = shadow.ShadowState({"SetTemp": 999}, {"SetTemp": 155}, 4, 165)
        readings = reported._readings(state, self.options)
        temp = _sensor(readings, "preset_temperature")
        self.assertIsNone(temp.native_value)
        self.assertNotIn("device_reported_at", temp.extra_state_attributes)
        self.assertEqual(temp.extra_state_attributes["available_temperature_c"], [45, 55])
        missing = _sensor(reported._readings(state, {}), "preset_volume")
        self.assertEqual(missing.extra_state_attributes, {"device_measurement": True})

    async def _set(self, requested, reports):
        client = AsyncMock()
        client.async_get_preset_options.return_value = self.options
        client.async_get_shadow_connection.return_value = ("example", "client")
        entry = SimpleNamespace(data={
            water.CONF_DEVICE_ID: "sample", water.CONF_NAME: "sample",
            water.CONF_MODEL: "sample", water.CONF_PRODUCT_TYPE: "WaterDispenser",
            water.CONF_ACCESS_TOKEN: "sample",
        })
        with patch.object(water, "PhilipsWaterApi", return_value=client):
            runtime = water.PhilipsWaterCoordinator(None, entry)
        with patch.object(preset, "PhilipsWaterShadow") as connection:
            device = connection.return_value.__aenter__.return_value
            device.async_read = AsyncMock(side_effect=reports)
            device.async_publish_preset = AsyncMock()
            result = await runtime.presets.async_set(requested)
        client.async_get_preset_options.assert_awaited_once()
        self.assertEqual(device.async_read.await_count, len(reports))
        return result, device.async_publish_preset, runtime.reported.async_set_updated_data

    async def test_publish_readback_without_another_poll(self):
        after = shadow.ShadowState({"SetTemp": 11, "SetOutlet": 12}, {"SetTemp": 166, "SetOutlet": 166}, 4, 167)
        result, publish, update = await self._set({"SetTemp": 55, "SetOutlet": 200}, [self.before, after])
        self.assertEqual(result["status"], "updated")
        publish.assert_awaited_once_with({"SetTemp": 11, "SetOutlet": 12})
        update.assert_called_once_with(reported._readings(after, self.options))
        self.assertEqual(_sensor(update.call_args.args[0], "preset_temperature").native_value, "55 °C")

    async def test_no_op_uses_current_report(self):
        result, publish, update = await self._set({"SetTemp": "ambient"}, [self.before])
        self.assertEqual(result["status"], "already_set")
        publish.assert_not_awaited()
        update.assert_called_once_with(reported._readings(self.before, self.options))

    async def test_unsupported_combination_never_publishes(self):
        result, publish, update = await self._set({"SetTemp": 55, "SetOutlet": 250}, [])
        self.assertEqual(result, {
            "status": "unsupported", "availableTemperatureC": [45, 55],
            "availableTemperatureModes": ["ambient", "ice"], "availableVolumeMl": [200, 300],
        })
        publish.assert_not_awaited()
        update.assert_not_called()

    async def test_failed_readback_does_not_assume_the_requested_value(self):
        result, publish, update = await self._set({"SetTemp": 55}, [self.before, shadow.PhilipsWaterShadowError()])
        self.assertEqual(result["status"], "submitted")
        publish.assert_awaited_once()
        update.assert_called_once_with(reported._readings(self.before, self.options))


if __name__ == "__main__":
    unittest.main()
