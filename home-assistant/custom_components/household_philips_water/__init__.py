"""Read statistics and reported measurements from Philips Water Health."""

import asyncio
from datetime import timedelta
import logging

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .api import PhilipsWaterApi, PhilipsWaterApiError, PhilipsWaterAuthError, WaterDevice
from .const import (
    CONF_ACCESS_TOKEN,
    CONF_DEVICE_ID,
    CONF_MODEL,
    CONF_NAME,
    CONF_PRODUCT_TYPE,
    DOMAIN,
    HOUSEHOLD_PROXY,
)
from .preset import PhilipsWaterPresets, async_register_preset_service
from .reported import PhilipsWaterReportedCoordinator

_LOGGER = logging.getLogger(__name__)
_PLATFORMS = (Platform.SENSOR,)

type PhilipsWaterEntry = ConfigEntry[PhilipsWaterCoordinator]


class PhilipsWaterCoordinator(DataUpdateCoordinator[dict[str, int | float]]):
    """Poll the selected device using its Water Health account authorization."""

    def __init__(self, hass: HomeAssistant, entry: PhilipsWaterEntry) -> None:
        super().__init__(
            hass,
            _LOGGER,
            config_entry=entry,
            name="Philips Water Health",
            update_interval=timedelta(minutes=5),
            always_update=False,
        )
        self.device = WaterDevice(
            device_id=entry.data[CONF_DEVICE_ID],
            name=entry.data[CONF_NAME],
            model=entry.data[CONF_MODEL],
            product_type=entry.data[CONF_PRODUCT_TYPE],
        )
        session = async_get_clientsession(hass)
        self._api = PhilipsWaterApi(session, proxy=HOUSEHOLD_PROXY)
        self._token = entry.data[CONF_ACCESS_TOKEN]
        shadow_lock = asyncio.Lock()
        self.reported = None
        if self.device.product_type == "WaterDispenser":
            self.reported = PhilipsWaterReportedCoordinator(
                hass, entry, self._api, session, self._token, self.device.device_id, shadow_lock
            )
        self.presets = PhilipsWaterPresets(
            self._api,
            session,
            self._token,
            self.device.device_id,
            shadow_lock=shadow_lock,
            on_report=self.reported.async_accept_report if self.reported is not None else None,
        )

    async def _async_update_data(self) -> dict[str, int | float]:
        try:
            readings = await self._api.async_get_telemetry(
                self._token, self.device.device_id, self.device.product_type
            )
        except PhilipsWaterAuthError:
            raise ConfigEntryAuthFailed("Philips Water Health authorization expired") from None
        except PhilipsWaterApiError:
            raise UpdateFailed("Could not read Philips Water Health statistics") from None
        if not readings:
            raise UpdateFailed("Philips Water Health returned no water statistics")
        return readings


async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    """Register the preset service for configured devices."""
    async_register_preset_service(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: PhilipsWaterEntry) -> bool:
    """Register read-only sensors after a successful update."""
    coordinator = PhilipsWaterCoordinator(hass, entry)
    await coordinator.async_config_entry_first_refresh()
    entry.runtime_data = coordinator
    await hass.config_entries.async_forward_entry_setups(entry, _PLATFORMS)
    if coordinator.reported is not None:
        entry.async_create_background_task(
            hass, coordinator.reported.async_refresh(), f"{DOMAIN} fetch reported readings"
        )
    return True


async def async_unload_entry(hass: HomeAssistant, entry: PhilipsWaterEntry) -> bool:
    """Unload the sensors for this config entry."""
    return await hass.config_entries.async_unload_platforms(entry, _PLATFORMS)
