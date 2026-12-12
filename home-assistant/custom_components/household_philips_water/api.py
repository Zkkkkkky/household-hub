"""Sign in to Philips Water Health and read cumulative water statistics.

Wire fields referenced from https://github.com/hlhk2017/deerma_water/tree/
109c541e777b69e1566acd09e62ffe3a572e081f/custom_components.
"""

from dataclasses import dataclass
from math import isfinite
import re
from typing import Any

from aiohttp import ClientError, ClientSession, ClientTimeout

_ORIGIN = "https://iot.deerma.com"
_APP_ID = "9c3b124649fa11e98b6e02461a5b364e"
_TIMEOUT = ClientTimeout(total=10)
_PHONE = re.compile(r"(?:\+?86)?(1[0-9]{10})\Z")
_CODE = re.compile(r"[0-9]{6}\Z")
_DEVICE_ID = re.compile(r"[a-zA-Z0-9_:-][a-zA-Z0-9._:-]{0,127}\Z")
_PRODUCT_TYPES = frozenset({"WaterDispenser", "WaterPurifier", "WaterPurifierPro"})
_PRESET_LABELS = {
    "SetTemp": re.compile(r"([0-9]{1,3})\s*(?:℃|°\s*C|摄氏度)", re.IGNORECASE),
    "SetOutlet": re.compile(r"([0-9]{1,4})\s*mL", re.IGNORECASE),
}
_TEMPERATURE_MODES = {"常温": "ambient", "normal": "ambient", "冰水": "ice", "ice": "ice"}
type PresetOptions = dict[str, dict[int | str, int]]


class PhilipsWaterApiError(Exception):
    """The Philips Water Health request or response could not be used."""


class PhilipsWaterAuthError(PhilipsWaterApiError):
    """Philips Water Health rejected authentication."""


class PhilipsWaterInputError(PhilipsWaterApiError):
    """A phone number or SMS code has an invalid format."""


@dataclass(frozen=True)
class WaterDevice:
    """A supported water appliance that the account can read."""

    device_id: str
    name: str
    model: str | None
    product_type: str


def normalize_phone(phone: str) -> str:
    """Return the mainland China mobile number in international format."""
    match = _PHONE.fullmatch(phone.strip().replace(" ", "").replace("-", ""))
    if match is None:
        raise PhilipsWaterInputError("Enter a mainland China mobile number")
    return f"+86{match[1]}"


def _string(value: Any) -> str | None:
    if isinstance(value, str):
        return value.strip() or None
    return None


def _device_from_row(row: object) -> WaterDevice | None:
    if not isinstance(row, dict):
        return None
    product = row.get("product")
    if not isinstance(product, dict):
        return None
    product_type = product.get("category")
    if not isinstance(product_type, str) or product_type not in _PRODUCT_TYPES:
        return None
    device = row.get("device")
    if not isinstance(device, dict):
        device = {}
    raw_id = device.get("id") or row.get("device_id") or row.get("id")
    if not isinstance(raw_id, str) and type(raw_id) is not int:
        return None
    device_id = str(raw_id)
    if _DEVICE_ID.fullmatch(device_id) is None:
        return None
    model = _string(product.get("modelName"))
    name = (
        _string(row.get("deviceNickname"))
        or _string(product.get("seriesName"))
        or _string(device.get("name"))
        or model
        or "飞利浦饮水设备"
    )
    return WaterDevice(device_id, name, model, product_type)


def _nonnegative_number(value: object) -> float | None:
    if type(value) not in (str, int, float):
        return None
    try:
        number = float(value)
    except (ValueError, OverflowError):
        return None
    return number if isfinite(number) and number >= 0 else None


def _preset_options(row: dict[str, Any]) -> PresetOptions:
    """Map physical units to the exact model-supplied setting codes."""
    options: PresetOptions = {field: {} for field in _PRESET_LABELS}
    ambiguous: set[tuple[str, int | str]] = set()
    labels_by_code: dict[tuple[str, int], set[int | str]] = {}
    attributes = row.get("showAttributes")
    if not isinstance(attributes, list):
        return options
    for attribute in attributes:
        if not isinstance(attribute, dict) or not isinstance(field := attribute.get("id"), str):
            continue
        label_pattern = _PRESET_LABELS.get(field)
        values = attribute.get("valueMapping")
        if label_pattern is None or not isinstance(values, dict):
            continue
        for code, label in values.items():
            if isinstance(label, dict):
                label = label.get("zh-CN") or label.get("en")
            if not isinstance(label, str) or not isinstance(code, str) or re.fullmatch(r"[0-9]{1,9}", code) is None:
                continue
            label = label.strip()
            match = label_pattern.fullmatch(label)
            value: int | str | None = None
            if match:
                value = int(match[1])
            elif field == "SetTemp":
                value = _TEMPERATURE_MODES.get(label.casefold())
            if value is None:
                continue
            setting_code = int(code)
            labels_by_code.setdefault((field, setting_code), set()).add(value)
            if (field, value) in ambiguous:
                continue
            if value in options[field] and options[field][value] != setting_code:
                options[field].pop(value)
                ambiguous.add((field, value))
            else:
                options[field][value] = setting_code
    # A setting code with multiple labels cannot be verified on readback.
    for field, choices in options.items():
        options[field] = {
            value: code for value, code in choices.items()
            if len(labels_by_code[field, code]) == 1
        }
    return options


class PhilipsWaterApi:
    """Read device metadata and broker authorization through the vendor API."""

    def __init__(self, session: ClientSession, proxy: str | None = None) -> None:
        self._session = session
        self._proxy = proxy

    async def _request(
        self,
        method: str,
        path: str,
        *,
        access_token: str | None = None,
        body: dict[str, str] | None = None,
        params: dict[str, str] | None = None,
        verifying_sms: bool = False,
    ) -> Any:
        headers = {
            "Accept": "application/json",
            "Accept-Language": "zh-CN",
            "app_id": _APP_ID,
            "User-Agent": "okhttp/4.12.0",
        }
        if access_token is not None:
            if not re.fullmatch(r"[!-~]+", access_token):
                raise PhilipsWaterAuthError("The Philips Water Health token is invalid")
            headers["Authorization"] = f"Bearer {access_token}"
        try:
            async with self._session.request(
                method,
                f"{_ORIGIN}{path}",
                headers=headers,
                json=body,
                params=params,
                proxy=self._proxy,
                timeout=_TIMEOUT,
                allow_redirects=False,
                raise_for_status=False,
                ssl=True,
            ) as response:
                if response.status in {401, 403}:
                    raise PhilipsWaterAuthError("Philips Water Health rejected authentication")
                if not 200 <= response.status < 300:
                    raise PhilipsWaterApiError("Philips Water Health returned an HTTP error")
                payload = await response.json()
        except (ClientError, TimeoutError, ValueError):
            raise PhilipsWaterApiError("Could not read from Philips Water Health") from None

        if not isinstance(payload, dict):
            raise PhilipsWaterApiError("Philips Water Health returned an invalid response")
        code = payload.get("code")
        if code in (401, "401", 403, "403"):
            raise PhilipsWaterAuthError("Philips Water Health rejected authentication")
        if (type(code) is int and code == 0) or code == "0" or payload.get("success") is True:
            return payload.get("data")
        if verifying_sms and (type(code) is int or payload.get("success") is False):
            raise PhilipsWaterAuthError("Philips Water Health declined the SMS sign-in")
        raise PhilipsWaterApiError("Philips Water Health rejected the request")

    async def async_request_sms(self, phone: str) -> None:
        """Ask the vendor to send a login code to the given mobile number."""
        await self._request(
            "POST",
            "/api/app/captcha",
            body={
                "account": normalize_phone(phone),
                "accountType": "mobile",
                "areaCode": "+86",
                "captchaType": "login",
            },
        )

    async def async_verify_sms(self, phone: str, code: str) -> str:
        """Exchange the one-time SMS code for an access token."""
        code = code.strip()
        if _CODE.fullmatch(code) is None:
            raise PhilipsWaterInputError("Enter the six-digit SMS code")
        data = await self._request(
            "POST",
            "/api/app/session/",
            body={
                "account": normalize_phone(phone),
                "language": "zh-CN",
                "pin": code,
                # This session does not have a mobile push registration.
                "registrationId": "",
                "system": "android",
                "verify": "captcha",
            },
            verifying_sms=True,
        )
        token = data.get("accessToken") if isinstance(data, dict) else None
        if not isinstance(token, str) or not re.fullmatch(r"[!-~]+", token):
            raise PhilipsWaterApiError("Philips Water Health did not return an access token")
        return token

    async def async_list_devices(self, access_token: str) -> tuple[WaterDevice, ...]:
        """List supported water appliances across all rooms in the account."""
        return tuple(device for device, _ in (await self._async_device_rows(access_token)).values())

    async def _async_device_rows(
        self, access_token: str
    ) -> dict[str, tuple[WaterDevice, dict[str, Any]]]:
        rooms = await self._request("GET", "/api/app/devices/", access_token=access_token)
        if not isinstance(rooms, list):
            raise PhilipsWaterApiError("Philips Water Health returned an invalid device list")
        devices: dict[str, tuple[WaterDevice, dict[str, Any]]] = {}
        for room in rooms:
            if not isinstance(room, dict):
                raise PhilipsWaterApiError("Philips Water Health returned an invalid room")
            rows = room.get("devices", [])
            if not isinstance(rows, list):
                raise PhilipsWaterApiError("Philips Water Health returned an invalid device list")
            for row in rows:
                device = _device_from_row(row)
                if device is not None:
                    devices.setdefault(device.device_id, (device, row))
        return devices

    async def async_get_preset_options(
        self, access_token: str, device_id: str, *, require_online: bool = True
    ) -> PresetOptions:
        """Read the live model-specific options for the authorized dispenser."""
        row = (await self._async_device_rows(access_token)).get(device_id)
        if row is None or row[0].product_type != "WaterDispenser":
            return {}
        if require_online and row[1].get("online") is False:
            raise PhilipsWaterApiError("The Philips water dispenser is offline")
        return _preset_options(row[1])

    async def async_get_shadow_connection(self, access_token: str, device_id: str) -> tuple[str, str]:
        """Read the signed MQTT address and client ID for one dispenser."""
        if _DEVICE_ID.fullmatch(device_id) is None:
            raise PhilipsWaterApiError("The Philips Water Health device is invalid")
        data = await self._request(
            "GET", f"/api/app/devices/{device_id}/mqtt", access_token=access_token
        )
        if not isinstance(data, dict) or data.get("deviceID") != device_id:
            raise PhilipsWaterApiError("Philips Water Health returned invalid connection details")
        host = _string(data.get("host"))
        client_id = _string(data.get("clientID"))
        if host is None or client_id is None:
            raise PhilipsWaterApiError("Philips Water Health returned incomplete connection details")
        return host, client_id

    async def async_get_telemetry(
        self, access_token: str, device_id: str, product_type: str
    ) -> dict[str, int | float]:
        """Read cumulative liters and, if reported, average TDS."""
        if _DEVICE_ID.fullmatch(device_id) is None or product_type not in _PRODUCT_TYPES:
            raise PhilipsWaterApiError("The Philips Water Health device is invalid")
        data = await self._request(
            "GET",
            f"/api/app/devices/{device_id}/totalWater",
            access_token=access_token,
            params={"product_type": product_type},
        )
        if not isinstance(data, dict):
            raise PhilipsWaterApiError("Philips Water Health returned invalid water statistics")
        telemetry = {}
        for field, key in (("totalWater", "total_water"), ("averageTds", "average_tds")):
            value = _nonnegative_number(data.get(field))
            if value is not None:
                telemetry[key] = value
        return telemetry
