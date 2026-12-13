"""Set up a selected Ecovacs robot through the official Open Platform."""

from dataclasses import dataclass
from datetime import timedelta
import logging

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .api import CommandError, EcovacsApi, EcovacsApiError, EcovacsAuthError, Robot, RobotState
from .const import CONF_ACCESS_KEY, CONF_MODEL, CONF_NICKNAME, HOUSEHOLD_PROXY

_LOGGER = logging.getLogger(__name__)
_PLATFORMS = (Platform.VACUUM,)


@dataclass(frozen=True)
class EcovacsRuntime:
    """Share the authenticated client and selected target with the vacuum entity."""

    api: EcovacsApi
    robot: Robot
    coordinator: DataUpdateCoordinator[RobotState]


type EcovacsEntry = ConfigEntry[EcovacsRuntime]


async def async_setup_entry(hass: HomeAssistant, entry: EcovacsEntry) -> bool:
    """Start polling the configured robot and register its entity."""
    api = EcovacsApi(
        async_get_clientsession(hass), entry.data[CONF_ACCESS_KEY], HOUSEHOLD_PROXY
    )
    robot = Robot(nickname=entry.data[CONF_NICKNAME], model=entry.data[CONF_MODEL])
    previous_errors: tuple[CommandError, ...] = ()

    async def update() -> RobotState:
        nonlocal previous_errors
        try:
            state = await api.read_state(robot)
        except EcovacsAuthError as error:
            raise ConfigEntryAuthFailed("Ecovacs access key was rejected") from error
        except EcovacsApiError as error:
            raise UpdateFailed(str(error)) from error

        for error in state.errors:
            if error not in previous_errors:
                _LOGGER.warning(
                    "Ecovacs diagnostic entry=%s operation=%s code=%s",
                    entry.entry_id,
                    error.operation,
                    error.code if error.code is not None else "unknown",
                )
        previous_errors = state.errors
        return state

    coordinator = DataUpdateCoordinator(
        hass,
        _LOGGER,
        config_entry=entry,
        name="Ecovacs Open Platform",
        update_interval=timedelta(minutes=2),
        update_method=update,
        always_update=False,
    )
    await coordinator.async_config_entry_first_refresh()
    entry.runtime_data = EcovacsRuntime(api, robot, coordinator)
    await hass.config_entries.async_forward_entry_setups(entry, _PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: EcovacsEntry) -> bool:
    """Unload the device platform when its config entry is removed or reloaded."""
    return await hass.config_entries.async_unload_platforms(entry, _PLATFORMS)
