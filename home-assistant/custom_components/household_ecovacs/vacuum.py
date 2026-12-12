"""Expose Ecovacs status and controls as a Home Assistant vacuum entity."""

import asyncio
from typing import Any

from homeassistant.components.vacuum import (
    StateVacuumEntity,
    VacuumActivity,
    VacuumEntityFeature,
)
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from . import EcovacsEntry
from .api import EcovacsApiError, EcovacsAuthError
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
    _attr_supported_features = (
        VacuumEntityFeature.STATE
        | VacuumEntityFeature.START
        | VacuumEntityFeature.PAUSE
        | VacuumEntityFeature.STOP
        | VacuumEntityFeature.RETURN_HOME
    )

    def __init__(self, entry: EcovacsEntry) -> None:
        super().__init__(entry.runtime_data.coordinator)
        self._entry = entry
        self._control_lock = asyncio.Lock()
        self._attr_unique_id = entry.entry_id
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry.entry_id)},
            manufacturer="Ecovacs",
            name=entry.data[CONF_NICKNAME],
            model=entry.data[CONF_MODEL],
        )

    async def _async_control(self, action: str) -> None:
        """Reject overlapping commands and let actual telemetry update the state."""
        if self._control_lock.locked():
            raise HomeAssistantError("Another Ecovacs command is in progress")
        async with self._control_lock:
            runtime = self._entry.runtime_data
            try:
                await runtime.api.control(runtime.robot, action)
            except EcovacsAuthError as error:
                self._entry.async_start_reauth(self.hass)
                raise HomeAssistantError("Renew the Ecovacs access key") from error
            except EcovacsApiError as error:
                raise HomeAssistantError(str(error)) from error
            await self.coordinator.async_request_refresh()

    async def async_start(self) -> None:
        """Resume a paused job or start automatic whole-home cleaning."""
        await self._async_control(
            "resume" if self.activity == VacuumActivity.PAUSED else "start"
        )

    async def async_pause(self) -> None:
        """Pause the current job without cancelling it."""
        await self._async_control("pause")

    async def async_stop(self, **kwargs: Any) -> None:
        """Stop cleaning or interrupt a return to the dock."""
        await self._async_control(
            "stop_return" if self.activity == VacuumActivity.RETURNING else "stop"
        )

    async def async_return_to_base(self, **kwargs: Any) -> None:
        """Send the vacuum back to its dock."""
        await self._async_control("return_to_base")

    @property
    def activity(self) -> VacuumActivity | None:
        """Return the activity reported by Ecovacs."""
        activity = self.coordinator.data.activity
        if activity == "charging":
            return VacuumActivity.DOCKED
        return VacuumActivity(activity) if activity is not None else None

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        """Return the reported battery level and safe diagnostics from the last poll."""
        attributes: dict[str, Any] = {}
        if (battery := self.coordinator.data.battery) is not None:
            attributes["battery_level"] = battery
        if self.coordinator.last_update_success:
            if self.coordinator.data.activity == "charging":
                attributes["charging"] = True
            attributes["vendor_api_errors"] = [
                {"operation": error.operation, "code": error.code}
                for error in self.coordinator.data.errors
            ]
        return attributes or None
