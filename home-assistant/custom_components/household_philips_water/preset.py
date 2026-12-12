"""Home Assistant action for the two Philips water dispenser presets."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any

import voluptuous as vol

from homeassistant.auth.permissions.const import POLICY_CONTROL
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant, ServiceCall, SupportsResponse
from homeassistant.helpers import device_registry as dr, entity_registry as er
from homeassistant.helpers import config_validation as cv

from .api import PhilipsWaterApi, PhilipsWaterApiError
from .const import DOMAIN, HOUSEHOLD_PROXY
from .shadow import (
    PhilipsWaterShadow,
    PhilipsWaterShadowError,
    PhilipsWaterShadowRejected,
    PhilipsWaterShadowUnconfirmed,
    ShadowState,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Collection

    from aiohttp import ClientSession

    from .api import PresetOptions

_SERVICE = "set_preset"
_SCHEMA = vol.Schema(
    {
        vol.Required("device_id"): cv.string,
        vol.Optional("temperature_c"): vol.All(int, vol.Range(min=0, max=100)),
        vol.Optional("temperature_mode"): vol.In(("ambient", "ice")),
        vol.Optional("volume_ml"): vol.All(int, vol.Range(min=1, max=9999)),
    }
)


def _preset_code(value: Any) -> int | None:
    if type(value) is int:
        return value
    if isinstance(value, str) and len(value) <= 9 and value.isascii() and value.isdecimal():
        return int(value)
    return None


def temperature_choices(values: Collection[int | str]) -> tuple[list[int], list[str]]:
    """Return the model's temperatures and modes allowed by the service schema."""
    degrees = sorted(v for v in values if type(v) is int and 0 <= v <= 100)
    modes = [mode for mode in ("ambient", "ice") if mode in values]
    return degrees, modes


def volume_choices(values: Collection[int | str]) -> list[int]:
    """Return the model's volumes allowed by the service schema."""
    return sorted(v for v in values if type(v) is int and 1 <= v <= 9999)


def _observed(
    requested: dict[str, int | str], options: PresetOptions, state: ShadowState
) -> dict[str, int | str]:
    readings = {}
    for field in requested:
        code = _preset_code(state.reported.get(field))
        value = next((value for value, option in options[field].items() if option == code), None)
        if value is not None:
            if field == "SetOutlet":
                readings["observedVolumeMl"] = value
            elif isinstance(value, str):
                readings["observedTemperatureMode"] = value
            else:
                readings["observedTemperatureC"] = value
    return readings


def _applied(before: ShadowState, after: ShadowState, changes: dict[str, int]) -> bool:
    return (
        before.timestamp is not None
        and before.version is not None
        and after.version is not None
        and after.version > before.version
        and all(
            _preset_code(after.reported.get(field)) == code
            and after.timestamps.get(field, -1) >= before.timestamp
            for field, code in changes.items()
        )
    )


class PhilipsWaterPresets:
    """Serialize settings for a single loaded device."""

    def __init__(
        self,
        api: PhilipsWaterApi,
        session: ClientSession,
        token: str,
        device_id: str,
        *,
        shadow_lock: asyncio.Lock | None = None,
        on_report: Callable[[ShadowState, PresetOptions], None] | None = None,
    ) -> None:
        self._api = api
        self._session = session
        self._token = token
        self._device_id = device_id
        self._lock = shadow_lock if shadow_lock is not None else asyncio.Lock()
        self._on_report = on_report

    async def async_set(self, requested: dict[str, int | str]) -> dict[str, Any]:
        if self._lock.locked():
            return {"status": "busy"}
        async with self._lock:
            try:
                async with asyncio.timeout(30):
                    return await self._async_set(requested)
            except TimeoutError:
                return {"status": "unconfirmed"}

    async def _async_set(self, requested: dict[str, int | str]) -> dict[str, Any]:
        result: dict[str, Any] = {"status": "unavailable"}
        latest = None
        try:
            options = await self._api.async_get_preset_options(self._token, self._device_id)
            if not all(value in options.get(field, {}) for field, value in requested.items()):
                degrees, modes = temperature_choices(options.get("SetTemp", {}))
                return {
                    "status": "unsupported",
                    "availableTemperatureC": degrees,
                    "availableTemperatureModes": modes,
                    "availableVolumeMl": volume_choices(options.get("SetOutlet", {})),
                }
            host, client_id = await self._api.async_get_shadow_connection(self._token, self._device_id)
            async with PhilipsWaterShadow(
                self._session, HOUSEHOLD_PROXY, host, client_id, self._device_id
            ) as shadow:
                before = await shadow.async_read()
                latest = before
                result.update(_observed(requested, options, before))
                if _preset_code(before.reported.get("Status")) in {3, 4}:
                    result["status"] = "busy"
                    return result
                if before.version is None or before.timestamp is None or any(
                    _preset_code(before.reported.get(field)) is None for field in requested
                ):
                    return result

                changes = {
                    field: options[field][value]
                    for field, value in requested.items()
                    if _preset_code(before.reported.get(field)) != options[field][value]
                }
                if not changes:
                    result["status"] = "already_set"
                    return result

                try:
                    await shadow.async_publish_preset(changes)
                except PhilipsWaterShadowRejected:
                    return {**result, "status": "rejected"}
                except PhilipsWaterShadowUnconfirmed:
                    return {**result, "status": "unconfirmed"}
                result["status"] = "submitted"
                for delay in (0, 0.5, 1):
                    await asyncio.sleep(delay)
                    after = await shadow.async_read()
                    latest = after
                    result = {"status": "submitted", **_observed(requested, options, after)}
                    if _applied(before, after, changes):
                        result["status"] = "updated"
                        break
        except (PhilipsWaterApiError, PhilipsWaterShadowError):
            pass
        finally:
            # Only publish values the device actually reported, including no-op reads.
            if latest is not None and self._on_report is not None:
                self._on_report(latest, options)
        return result


def async_register_preset_service(hass: HomeAssistant) -> None:
    """Register the service and enforce the caller's entity control permissions."""

    async def set_preset(call: ServiceCall) -> dict[str, Any]:
        temperature = call.data.get("temperature_c")
        mode = call.data.get("temperature_mode")
        volume = call.data.get("volume_ml")
        if (temperature is not None and (type(temperature) is not int or mode is not None)) or (
            volume is not None and type(volume) is not int
        ):
            return {"status": "unsupported"}
        requested = {
            field: value
            for field, value in (("SetTemp", temperature if mode is None else mode), ("SetOutlet", volume))
            if value is not None
        }
        if not requested:
            return {"status": "unsupported"}

        device_id = call.data["device_id"]
        device = dr.async_get(hass).async_get(device_id)
        if device is None:
            return {"status": "unavailable"}
        entry: PhilipsWaterEntry
        entries = [
            entry
            for entry in hass.config_entries.async_entries(DOMAIN)
            if entry.entry_id in device.config_entries
            and entry.state is ConfigEntryState.LOADED
            and (DOMAIN, entry.runtime_data.device.device_id) in device.identifiers
        ]
        if len(entries) != 1:
            return {"status": "unavailable"}
        if call.context.user_id is not None:
            user = await hass.auth.async_get_user(call.context.user_id)
            entities = [
                entity.entity_id
                for entity in er.async_entries_for_device(er.async_get(hass), device_id)
                if entity.platform == DOMAIN
            ]
            if user is None or not entities or not all(
                user.permissions.check_entity(entity_id, POLICY_CONTROL) for entity_id in entities
            ):
                return {"status": "permission_denied"}
        return await entries[0].runtime_data.presets.async_set(requested)

    hass.services.async_register(
        DOMAIN, _SERVICE, set_preset, schema=_SCHEMA, supports_response=SupportsResponse.ONLY
    )
