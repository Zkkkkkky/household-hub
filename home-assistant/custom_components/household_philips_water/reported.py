"""Poll the settings and measurements last reported by the dispenser."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
import logging
from typing import TYPE_CHECKING

from homeassistant.core import callback
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .api import PhilipsWaterApiError, _nonnegative_number
from .const import HOUSEHOLD_PROXY
from .preset import _preset_code
from .shadow import PhilipsWaterShadow, PhilipsWaterShadowError

if TYPE_CHECKING:
    from aiohttp import ClientSession

    from homeassistant.config_entries import ConfigEntry
    from homeassistant.core import HomeAssistant

    from .api import PhilipsWaterApi, PresetOptions
    from .shadow import ShadowState

_LOGGER = logging.getLogger(__name__)
_TEMPERATURE_MODES = {"ambient": "常温", "ice": "冰水"}


@dataclass(frozen=True)
class ReportedReading:
    """One setting or measurement with the device shadow's field timestamp."""

    value: int | float | str | None
    reported_at: str | None
    choices: frozenset[int | str] = frozenset()


def _reported_at(timestamp: int | None) -> str | None:
    if timestamp is None:
        return None
    try:
        return datetime.fromtimestamp(timestamp, UTC).isoformat()
    except (OverflowError, OSError, ValueError):
        return None


def _readings(state: ShadowState, options: PresetOptions) -> dict[str, ReportedReading]:
    readings: dict[str, ReportedReading] = {}
    for field, key in (("SetTemp", "preset_temperature"), ("SetOutlet", "preset_volume")):
        code = _preset_code(state.reported.get(field))
        choices = options.get(field, {})
        matches = [value for value, option in choices.items() if option == code]
        value = matches[0] if len(matches) == 1 else None
        if isinstance(value, str):
            value = _TEMPERATURE_MODES.get(value) if field == "SetTemp" else None
        if choices:
            reported_at = _reported_at(state.timestamps.get(field)) if value is not None else None
            readings[key] = ReportedReading(value, reported_at, frozenset(choices))

    for field, key in (("TDS", "purified_tds"), ("PC5in1FilterLife", "filter_life")):
        number = _nonnegative_number(state.reported.get(field))
        if number is not None and (key != "filter_life" or number <= 100):
            readings[key] = ReportedReading(number, _reported_at(state.timestamps.get(field)))
    return readings


class PhilipsWaterReportedCoordinator(DataUpdateCoordinator[dict[str, ReportedReading]]):
    """Read the vendor shadow periodically without issuing actuator commands."""

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        api: PhilipsWaterApi,
        session: ClientSession,
        token: str,
        device_id: str,
        shadow_lock: asyncio.Lock,
    ) -> None:
        super().__init__(
            hass,
            _LOGGER,
            config_entry=entry,
            name="Philips Water Health reported readings",
            update_interval=timedelta(minutes=5),
            always_update=False,
        )
        self._api = api
        self._session = session
        self._token = token
        self._device_id = device_id
        self._shadow_lock = shadow_lock

    @callback
    def async_accept_report(self, state: ShadowState, options: PresetOptions) -> None:
        """Publish the last actual service readback without polling the cloud again."""
        readings = _readings(state, options)
        if not self.last_update_success or readings != self.data:
            self.async_set_updated_data(readings)

    async def _async_update_data(self) -> dict[str, ReportedReading]:
        try:
            async with asyncio.timeout(25), self._shadow_lock:
                options = await self._api.async_get_preset_options(
                    self._token, self._device_id, require_online=False
                )
                host, client_id = await self._api.async_get_shadow_connection(
                    self._token, self._device_id
                )
                async with PhilipsWaterShadow(
                    self._session, HOUSEHOLD_PROXY, host, client_id, self._device_id
                ) as shadow:
                    state = await shadow.async_read()
        except (PhilipsWaterApiError, PhilipsWaterShadowError, TimeoutError):
            raise UpdateFailed("Could not read the Philips Water Health device report") from None
        return _readings(state, options)
