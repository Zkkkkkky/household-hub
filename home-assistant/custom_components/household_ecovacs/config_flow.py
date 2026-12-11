"""Configure an Ecovacs Open Platform access key and select one robot."""

from collections.abc import Mapping
import hashlib
import json
from typing import Any

import probatio

from homeassistant.config_entries import ConfigEntry, ConfigFlow, ConfigFlowResult
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import (
    SelectSelector,
    SelectSelectorConfig,
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)

from .api import EcovacsApi, EcovacsApiError, EcovacsAuthError, Robot
from .const import (
    CONF_ACCESS_KEY,
    CONF_MODEL,
    CONF_NICKNAME,
    CONF_ROBOT,
    DOMAIN,
    HOUSEHOLD_PROXY,
)


def _key_schema() -> probatio.Schema:
    return probatio.Schema(
        {
            probatio.Required(probatio.Secret(CONF_ACCESS_KEY)): TextSelector(
                TextSelectorConfig(type=TextSelectorType.PASSWORD)
            )
        }
    )


class EcovacsConfigFlow(ConfigFlow, domain=DOMAIN):
    """Set up one device and allow the key to be replaced in place."""

    VERSION = 1
    _access_key: str
    _robots: dict[str, Robot]

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Validate the personal key against the official device list."""
        errors: dict[str, str] = {}
        if user_input is not None:
            access_key = user_input[CONF_ACCESS_KEY].strip()
            robots, errors = await self._list_robots(access_key)
            if robots:
                self._access_key = access_key
                self._robots = {str(index): robot for index, robot in enumerate(robots)}
                return await self.async_step_robot()
        return self.async_show_form(
            step_id="user", data_schema=_key_schema(), errors=errors, last_step=False
        )

    async def async_step_robot(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Save the robot the user explicitly selected."""
        if user_input is not None:
            robot = self._robots[user_input[CONF_ROBOT]]
            # The Open Platform device list does not expose a stable device ID.
            identity = json.dumps([robot.nickname, robot.model], ensure_ascii=False)
            await self.async_set_unique_id(hashlib.sha256(identity.encode()).hexdigest())
            self._abort_if_unique_id_configured()
            return self.async_create_entry(
                title=robot.nickname,
                data={
                    CONF_ACCESS_KEY: self._access_key,
                    CONF_NICKNAME: robot.nickname,
                    CONF_MODEL: robot.model,
                },
            )

        options = [
            {
                "value": selection,
                "label": f"{robot.nickname} · {robot.model}" if robot.model else robot.nickname,
            }
            for selection, robot in self._robots.items()
        ]
        return self.async_show_form(
            step_id="robot",
            data_schema=probatio.Schema(
                {
                    probatio.Required(CONF_ROBOT): SelectSelector(
                        SelectSelectorConfig(options=options)
                    )
                }
            ),
        )

    async def async_step_reauth(self, entry_data: Mapping[str, Any]) -> ConfigFlowResult:
        """Prompt for a new access key after the old key was rejected."""
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Update the expired key without replacing the existing entity."""
        return await self._update_key(self._get_reauth_entry(), "reauth_confirm", user_input)

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Allow proactive key rotation from the integration page."""
        return await self._update_key(self._get_reconfigure_entry(), "reconfigure", user_input)

    async def _update_key(
        self, entry: ConfigEntry, step_id: str, user_input: dict[str, Any] | None
    ) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            access_key = user_input[CONF_ACCESS_KEY].strip()
            robots, errors = await self._list_robots(access_key)
            if robots:
                saved_robot = Robot(
                    nickname=entry.data[CONF_NICKNAME], model=entry.data[CONF_MODEL]
                )
                if saved_robot in robots:
                    return self.async_update_reload_and_abort(
                        entry, data_updates={CONF_ACCESS_KEY: access_key}
                    )
                errors["base"] = "robot_missing"
        return self.async_show_form(step_id=step_id, data_schema=_key_schema(), errors=errors)

    async def _list_robots(self, access_key: str) -> tuple[list[Robot], dict[str, str]]:
        if not access_key:
            return [], {"base": "invalid_auth"}
        api = EcovacsApi(async_get_clientsession(self.hass), access_key, HOUSEHOLD_PROXY)
        try:
            robots = await api.list_devices()
        except EcovacsAuthError:
            return [], {"base": "invalid_auth"}
        except EcovacsApiError:
            return [], {"base": "cannot_connect"}
        if not robots:
            return [], {"base": "no_robots"}
        return robots, {}
