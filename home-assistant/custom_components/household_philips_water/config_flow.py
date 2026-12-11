"""Authorize a Philips Water Health account by SMS and select a device."""

from collections.abc import Mapping
from typing import Any

import probatio

from homeassistant.config_entries import SOURCE_REAUTH, ConfigFlow, ConfigFlowResult
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import (
    SelectSelector,
    SelectSelectorConfig,
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)

from .api import (
    PhilipsWaterApi,
    PhilipsWaterApiError,
    PhilipsWaterAuthError,
    PhilipsWaterInputError,
    WaterDevice,
    normalize_phone,
)
from .const import (
    CONF_ACCESS_TOKEN,
    CONF_CODE,
    CONF_DEVICE_ID,
    CONF_MODEL,
    CONF_NAME,
    CONF_PHONE,
    CONF_PRODUCT_TYPE,
    DOMAIN,
    HOUSEHOLD_PROXY,
)


class PhilipsWaterConfigFlow(ConfigFlow, domain=DOMAIN):
    """Keep the phone and verification code in the interactive flow."""

    VERSION = 1
    _phone: str
    _token: str
    _devices: dict[str, WaterDevice]

    def _api(self) -> PhilipsWaterApi:
        return PhilipsWaterApi(async_get_clientsession(self.hass), proxy=HOUSEHOLD_PROXY)

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Request a code on the phone already associated with the app."""
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                phone = normalize_phone(user_input[CONF_PHONE])
                await self._api().async_request_sms(phone)
            except PhilipsWaterInputError:
                errors[CONF_PHONE] = "invalid_phone"
            except PhilipsWaterAuthError:
                errors["base"] = "sms_rejected"
            except PhilipsWaterApiError:
                errors["base"] = "cannot_connect"
            else:
                self._phone = phone
                return await self.async_step_code()

        return self.async_show_form(
            step_id="user",
            data_schema=probatio.Schema(
                {
                    probatio.Required(probatio.Secret(CONF_PHONE)): TextSelector(
                        TextSelectorConfig(type=TextSelectorType.TEL)
                    )
                }
            ),
            errors=errors,
            last_step=False,
        )

    async def async_step_code(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Use the SMS code to resolve the devices visible to this account."""
        errors: dict[str, str] = {}
        if user_input is not None:
            api = self._api()
            try:
                self._token = await api.async_verify_sms(self._phone, user_input[CONF_CODE])
            except (PhilipsWaterAuthError, PhilipsWaterInputError):
                errors[CONF_CODE] = "invalid_code"
            except PhilipsWaterApiError:
                errors["base"] = "cannot_connect"
            else:
                return await self.async_step_device()

        return self.async_show_form(
            step_id="code",
            data_schema=probatio.Schema(
                {
                    probatio.Required(probatio.Secret(CONF_CODE)): TextSelector(
                        TextSelectorConfig(type=TextSelectorType.PASSWORD)
                    )
                }
            ),
            errors=errors,
            last_step=self.source == SOURCE_REAUTH,
        )

    async def async_step_device(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Verify telemetry for the selected device before creating its entry."""
        api = self._api()
        if user_input is None:
            try:
                devices = await api.async_list_devices(self._token)
            except PhilipsWaterAuthError:
                return self.async_abort(reason="auth_failed")
            except PhilipsWaterApiError:
                return self.async_abort(reason="cannot_list_devices")
            self._devices = {device.device_id: device for device in devices}
            if not self._devices:
                return self.async_abort(reason="no_devices")

        entry = self._get_reauth_entry() if self.source == SOURCE_REAUTH else None
        device_id = entry.data[CONF_DEVICE_ID] if entry else (user_input or {}).get(CONF_DEVICE_ID)
        errors: dict[str, str] = {}
        if device_id is not None:
            device = self._devices.get(device_id)
            if device is None:
                return self.async_abort(reason="device_missing")
            try:
                readings = await api.async_get_telemetry(
                    self._token, device.device_id, device.product_type
                )
            except PhilipsWaterAuthError:
                return self.async_abort(reason="auth_failed")
            except PhilipsWaterApiError:
                error = "cannot_read_device"
            else:
                if readings:
                    if entry is not None:
                        return self.async_update_reload_and_abort(
                            entry,
                            data_updates={
                                CONF_ACCESS_TOKEN: self._token,
                                CONF_PRODUCT_TYPE: device.product_type,
                            },
                        )
                    await self.async_set_unique_id(device.device_id)
                    self._abort_if_unique_id_configured()
                    return self.async_create_entry(
                        title=device.name,
                        data={
                            CONF_ACCESS_TOKEN: self._token,
                            CONF_DEVICE_ID: device.device_id,
                            CONF_NAME: device.name,
                            CONF_MODEL: device.model,
                            CONF_PRODUCT_TYPE: device.product_type,
                        },
                    )
                error = "no_readings"
            if entry is not None:
                return self.async_abort(reason=error)
            errors["base"] = error

        options = [
            {
                "value": device.device_id,
                "label": f"{device.name} · {device.model}" if device.model else device.name,
            }
            for device in self._devices.values()
        ]
        return self.async_show_form(
            step_id="device",
            data_schema=probatio.Schema(
                {
                    probatio.Required(CONF_DEVICE_ID): SelectSelector(
                        SelectSelectorConfig(options=options)
                    )
                }
            ),
            errors=errors,
            last_step=True,
        )

    async def async_step_reauth(self, entry_data: Mapping[str, Any]) -> ConfigFlowResult:
        """Repeat authorization for the device already configured."""
        return await self.async_step_user()
