"""Expose usage statistics and readings reported by a Philips device."""

from __future__ import annotations

from typing import TYPE_CHECKING

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.const import PERCENTAGE, UnitOfRatio, UnitOfVolume
from homeassistant.core import HomeAssistant
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity, DataUpdateCoordinator

from .const import DOMAIN
from .preset import temperature_choices, volume_choices

if TYPE_CHECKING:
    from . import PhilipsWaterEntry
    from .api import WaterDevice
    from .reported import ReportedReading


STATISTICS = (
    SensorEntityDescription(
        key="total_water",
        name="Total water usage",
        translation_key="total_water",
        device_class=SensorDeviceClass.WATER,
        native_unit_of_measurement=UnitOfVolume.LITERS,
        state_class=SensorStateClass.TOTAL_INCREASING,
    ),
    SensorEntityDescription(
        key="average_tds",
        name="Average TDS",
        translation_key="average_tds",
        native_unit_of_measurement=UnitOfRatio.PARTS_PER_MILLION,
    ),
)

REPORTED_SENSORS = (
    SensorEntityDescription(
        key="preset_temperature",
        name="Preset water temperature",
        translation_key="preset_temperature",
    ),
    SensorEntityDescription(
        key="preset_volume",
        name="Preset water volume",
        translation_key="preset_volume",
        native_unit_of_measurement=UnitOfVolume.MILLILITERS,
    ),
    SensorEntityDescription(
        key="purified_tds",
        name="Purified water TDS",
        translation_key="purified_tds",
        native_unit_of_measurement=UnitOfRatio.PARTS_PER_MILLION,
    ),
    SensorEntityDescription(
        key="filter_life",
        name="Remaining 5-in-1 filter life",
        translation_key="filter_life",
        native_unit_of_measurement=PERCENTAGE,
    ),
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: PhilipsWaterEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Register the water statistics and any supported device readings."""
    coordinator = entry.runtime_data
    device = coordinator.device
    sensors: list[PhilipsWaterSensor] = [
        PhilipsWaterStatisticSensor(coordinator, device, description)
        for description in STATISTICS
    ]
    if coordinator.reported is not None:
        sensors.extend(
            PhilipsWaterReportedSensor(coordinator.reported, device, description)
            for description in REPORTED_SENSORS
        )
    async_add_entities(sensors)


class PhilipsWaterSensor(CoordinatorEntity, SensorEntity):
    """Group each sensor with the same Home Assistant device."""

    _attr_has_entity_name = True

    def __init__(
        self,
        coordinator: DataUpdateCoordinator,
        device: WaterDevice,
        description: SensorEntityDescription,
    ) -> None:
        super().__init__(coordinator)
        self.entity_description = description
        self._attr_unique_id = f"{device.device_id}_{description.key}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, device.device_id)},
            manufacturer="Philips",
            model=device.model,
            name=device.name,
        )


class PhilipsWaterStatisticSensor(PhilipsWaterSensor):
    """Display a statistic from the water usage API."""

    @property
    def native_value(self) -> int | float | None:
        """Keep an unreported reading unknown and preserve zero readings."""
        return self.coordinator.data.get(self.entity_description.key)


class PhilipsWaterReportedSensor(PhilipsWaterSensor):
    """Display one device reading with its own report time."""

    @property
    def _reading(self) -> ReportedReading | None:
        if self.coordinator.data is None:
            return None
        return self.coordinator.data.get(self.entity_description.key)

    @property
    def native_value(self) -> int | float | str | None:
        reading = self._reading
        if reading is None:
            return None
        if self.entity_description.key == "preset_temperature" and isinstance(
            reading.value, (int, float)
        ):
            return f"{reading.value:g} °C"
        return reading.value

    @property
    def extra_state_attributes(self) -> dict[str, bool | str | list[int] | list[str]]:
        """Expose only model-supplied choices accepted by the preset service."""
        attrs: dict[str, bool | str | list[int] | list[str]] = {"device_measurement": True}
        reading = self._reading
        if reading is None:
            return attrs
        if reading.reported_at is not None:
            attrs["device_reported_at"] = reading.reported_at
        if self.entity_description.key == "preset_temperature":
            degrees, modes = temperature_choices(reading.choices)
            if degrees:
                attrs["available_temperature_c"] = degrees
            if modes:
                attrs["available_temperature_modes"] = modes
        elif self.entity_description.key == "preset_volume":
            volumes = volume_choices(reading.choices)
            if volumes:
                attrs["available_volume_ml"] = volumes
        return attrs
