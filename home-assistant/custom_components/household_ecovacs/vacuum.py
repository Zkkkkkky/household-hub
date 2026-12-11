"""Expose the official Ecovacs status as a Home Assistant vacuum entity."""

from typing import Any

from homeassistant.components.vacuum import (
    StateVacuumEntity,
    VacuumActivity,
    VacuumEntityFeature,
)
from homeassistant.core import HomeAssistant
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from . import EcovacsEntry
from .const import CONF_MODEL, CONF_NICKNAME, DOMAIN


async def async_setup_entry(
    hass: HomeAssistant,
    entry: EcovacsEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the selected robot to the device and entity registries."""
    async_add_entities([EcovacsVacuum(entry)])


class EcovacsVacuum(CoordinatorEntity, StateVacuumEntity):
    """Represent the robot's current activity and battery level."""

    _attr_has_entity_name = True
    _attr_name = None
    _attr_supported_features = VacuumEntityFeature.STATE

    def __init__(self, entry: EcovacsEntry) -> None:
        super().__init__(entry.runtime_data)
        self._attr_unique_id = entry.entry_id
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry.entry_id)},
            manufacturer="Ecovacs",
            name=entry.data[CONF_NICKNAME],
            model=entry.data[CONF_MODEL],
        )

    @property
    def activity(self) -> VacuumActivity | None:
        """Return the activity reported by Ecovacs."""
        activity = self.coordinator.data.activity
        return VacuumActivity(activity) if activity is not None else None

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        """Return the reported battery level and safe diagnostics from the last poll."""
        attributes: dict[str, Any] = {}
        if (battery := self.coordinator.data.battery) is not None:
            attributes["battery_level"] = battery
        if self.coordinator.last_update_success:
            attributes["vendor_api_errors"] = [
                {"operation": error.operation, "code": error.code}
                for error in self.coordinator.data.errors
            ]
        return attributes or None
