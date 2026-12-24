"""Standalone Philips Water Health worker. One private JSON exchange over stdio."""

import asyncio
from contextlib import asynccontextmanager
from datetime import UTC, datetime
import hashlib
import json
from pathlib import Path
import re
import sys

# Share only the two vendor protocol modules. Neither imports the HA package,
# its registry, credentials, or runtime configuration.
_CLIENT = Path(__file__).resolve().parents[1] / "home-assistant" / "custom_components" / "household_philips_water"
sys.path.insert(0, str(_CLIENT))
from aiohttp import ClientSession, DummyCookieJar
from api import (
    PhilipsWaterApi, PhilipsWaterApiError, PhilipsWaterAuthError, PhilipsWaterInputError,
    _device_from_row, _nonnegative_number, _preset_options, normalize_phone,
)
from shadow import PhilipsWaterShadow, PhilipsWaterShadowError, PhilipsWaterShadowRejected

_MODES = {"ambient": "常温", "ice": "冰水"}
_REQUEST_TIMEOUT = 30
_READBACK_TIMEOUT = 8
_READBACK_DELAYS = (0, 0.5, 1, 2, 3)
_FIELDS = {
    "sms": {"op", "phone"},
    "login": {"op", "phone", "code"},
    "discover": {"op", "token"},
    "read": {"op", "token", "fingerprint"},
    "write": {"op", "token", "fingerprint", "preset"},
}


class Refusal(Exception):
    """Only fixed internal error codes may cross the process boundary."""


async def devices(api, token):
    # The vendor list helper deduplicates IDs. Never silently pick between
    # two rows that could have different models or setting codes.
    rooms = await api._request("GET", "/api/app/devices/", access_token=token)
    if not isinstance(rooms, list):
        raise Refusal("unavailable")
    found = {}
    for room in rooms:
        if not isinstance(room, dict) or not isinstance(room.get("devices", []), list):
            raise Refusal("unavailable")
        for row in room.get("devices", []):
            device = _device_from_row(row)
            if device is None:
                continue
            fingerprint = hashlib.sha256(device.device_id.encode("utf-8")).hexdigest()
            if fingerprint in found:
                raise Refusal("ambiguous")
            found[fingerprint] = (device, row)
    return found


def options(row):
    model = _preset_options(row)
    temps, volumes = model["SetTemp"], model["SetOutlet"]
    degrees = sorted(t for t in temps if type(t) is int and 0 <= t <= 100)
    amounts = sorted(v for v in volumes if type(v) is int and 1 <= v <= 9999)
    return {
        "SetTemp": {key: temps[key] for key in [*degrees, *_MODES] if key in temps},
        "SetOutlet": {ml: volumes[ml] for ml in amounts},
    }


def _code(value):
    if type(value) is int:
        return value
    if isinstance(value, str) and re.fullmatch("[0-9]{1,9}", value):
        return int(value)
    return None


def _pending_code(state, field):
    return _code(getattr(state, "pending_presets", {}).get(field))


def _sample(value, stamp=None):
    reported = None
    if value is not None and type(stamp) is int and stamp >= 0:
        try:
            reported = datetime.fromtimestamp(stamp, UTC).isoformat()
        except (OverflowError, OSError, ValueError):
            pass
    return {"value": value, "reportedAt": reported}


def preset_reading(state, field, choices):
    def decode(code):
        return next((_MODES.get(key, key) for key, setting in choices.items() if setting == code), None)

    value = decode(_code(state.reported.get(field))) if state else None
    reading = {
        **_sample(value, state.timestamps.get(field) if state else None),
        "options": [_MODES.get(key, key) for key in choices],
    }
    pending = decode(_pending_code(state, field))
    if value is not None and pending is not None and pending != value:
        reading["pending"] = pending
    return reading


def _readings(stats, state, choices):
    readings = {key: _sample(stats.get(key)) for key in ("total_water", "average_tds")}
    readings["preset_temperature"] = preset_reading(state, "SetTemp", choices["SetTemp"])
    readings["preset_volume"] = preset_reading(state, "SetOutlet", choices["SetOutlet"])
    for field, key in (("TDS", "purified_tds"), ("PC5in1FilterLife", "filter_life")):
        value = _nonnegative_number(state.reported.get(field)) if state else None
        if key == "filter_life" and value is not None and value > 100:
            value = None
        readings[key] = _sample(value, state.timestamps.get(field) if state else None)
    return readings


def _preset(data):
    if not isinstance(data, dict) or not data or data.keys() - {"temperatureC", "temperatureMode", "volumeMl"}:
        raise Refusal("invalid")
    requested = {}
    if "temperatureC" in data:
        value = data["temperatureC"]
        if type(value) is not int or not 0 <= value <= 100 or "temperatureMode" in data:
            raise Refusal("invalid")
        requested["SetTemp"] = value
    if "temperatureMode" in data:
        value = data["temperatureMode"]
        if not isinstance(value, str) or value not in _MODES:
            raise Refusal("invalid")
        requested["SetTemp"] = value
    if "volumeMl" in data:
        value = data["volumeMl"]
        if type(value) is not int or not 1 <= value <= 9999:
            raise Refusal("invalid")
        requested["SetOutlet"] = value
    return requested


async def fetch_shadow(api, connect, token, device_id, choices, requested, *, write_deadline=None):
    """Send at most one preset update. Only independent reads can confirm it."""
    if any(value not in choices[field] for field, value in requested.items()):
        raise Refusal("unsupported")
    host, client_id = await api.async_get_shadow_connection(token, device_id)
    async with connect(host, client_id, device_id) as shadow:
        before = await shadow.async_read()
        if not requested:
            return before, None
        if _code(before.reported.get("Status")) in {3, 4}:
            raise Refusal("busy")
        if before.timestamp is None or before.version is None:
            raise Refusal("unavailable")
        desired = {field: choices[field][value] for field, value in requested.items()}
        changes = {}
        for field, code in desired.items():
            current = _code(before.reported.get(field))
            if current not in choices[field].values():
                raise Refusal("unavailable")
            pending = _pending_code(before, field)
            if pending is not None and pending != current and code in (pending, current):
                # This command is either queued already or asking to keep a
                # setting that may change. Do not split a combined request.
                return before, "unconfirmed"
            if current != code:
                changes[field] = code
        if not changes:
            return before, "already_set"
        loop = asyncio.get_running_loop()
        if write_deadline is not None and loop.time() >= write_deadline:
            raise Refusal("unavailable")
        try:
            async with asyncio.timeout_at(write_deadline):
                await shadow.async_publish_preset(changes)
        except PhilipsWaterShadowRejected:
            raise Refusal("rejected") from None
        except Exception:
            # The broker may have received the request. Never issue it again.
            return before, "unconfirmed"

        # Acceptance can precede the appliance's report by several seconds.
        # Never put the desired settings in the sample or regress to an older
        # shadow if a later GET fails or returns an out-of-order response.
        latest = before
        deadline = loop.time() + _READBACK_TIMEOUT
        if write_deadline is not None:
            deadline = min(deadline, write_deadline)
        try:
            async with asyncio.timeout_at(deadline):
                for delay in _READBACK_DELAYS:
                    await asyncio.sleep(delay)
                    after = await shadow.async_read()
                    if (after.version is None or after.version <= latest.version
                            or not after.reported.keys() & {"SetTemp", "SetOutlet", "TDS", "PC5in1FilterLife"}):
                        continue
                    latest = after
                    if (all(after.timestamps.get(field, -1) >= before.timestamp for field in changes)
                            and all(_code(after.reported.get(field)) == code and _pending_code(after, field) in (None, code)
                                    for field, code in desired.items())):
                        return after, "updated"
        except Exception:
            return latest, "unconfirmed"
        return latest, "unconfirmed"


async def _statistics(api, token, device):
    try:
        return await api.async_get_telemetry(token, device.device_id, device.product_type)
    except PhilipsWaterAuthError:
        raise
    except (PhilipsWaterApiError, TimeoutError):
        return {}


async def _report(api, connect, token, device, choices):
    if device.product_type != "WaterDispenser":
        return None
    try:
        # Leave time to return the other source even if MQTT stalls.
        async with asyncio.timeout(18):
            state, _ = await fetch_shadow(api, connect, token, device.device_id, choices, {})
            return state
    except PhilipsWaterAuthError:
        raise
    except (PhilipsWaterApiError, PhilipsWaterShadowError, TimeoutError):
        return None


async def _authorize(request, api):
    if not isinstance(request["phone"], str):
        raise Refusal("invalid")
    try:
        phone = normalize_phone(request["phone"])
    except PhilipsWaterInputError:
        raise Refusal("invalid") from None
    if request["op"] == "sms":
        try:
            await api.async_request_sms(phone)
        except PhilipsWaterAuthError:
            raise Refusal("sms_rejected") from None
        return None
    if not isinstance(request["code"], str) or not re.fullmatch("[0-9]{6}", request["code"]):
        raise Refusal("invalid_code")
    try:
        return await api.async_verify_sms(phone, request["code"])
    except (PhilipsWaterAuthError, PhilipsWaterInputError):
        raise Refusal("invalid_code") from None


async def execute(request, api, connect):
    op = request.get("op") if isinstance(request, dict) else None
    if not isinstance(op, str) or set(request) != _FIELDS.get(op):
        raise Refusal("invalid")
    if op in ("sms", "login"):
        token = await _authorize(request, api)
        if op == "sms":
            return {"sent": True}
    else:
        token = request["token"]
    if not isinstance(token, str) or not re.fullmatch(r"[!-~]{1,8192}", token):
        raise Refusal("credentials")
    if op in ("discover", "login"):
        found = await devices(api, token)
        result = {"devices": [
            {"fingerprint": key, "name": device.name, "model": device.model or ""}
            for key, (device, _) in found.items()
        ]}
        if op == "login":
            result["token"] = token
        return result

    target = request["fingerprint"]
    if not isinstance(target, str) or not re.fullmatch("[0-9a-f]{64}", target):
        raise Refusal("invalid")
    requested = _preset(request["preset"]) if op == "write" else {}
    # Reserve two seconds for MQTT shutdown and writing the worker response.
    write_deadline = asyncio.get_running_loop().time() + _REQUEST_TIMEOUT - 2
    found = await devices(api, token)
    if target not in found:
        raise Refusal("missing")
    device, row = found[target]
    online = row.get("online") not in (False, "false", "0")
    choices = options(row if device.product_type == "WaterDispenser" else {})
    result = {"online": online}
    if requested:
        if not online:
            raise Refusal("offline")
        # Finish all account checks first. An expired session must never
        # conceal a write that has already been submitted to the broker.
        stats = await _statistics(api, token, device)
        state, result["status"] = await fetch_shadow(
            api, connect, token, device.device_id, choices, requested, write_deadline=write_deadline
        )
    else:
        stats, state = await asyncio.gather(
            _statistics(api, token, device), _report(api, connect, token, device, choices)
        )
    result["readings"] = _readings(stats, state, choices)
    if not requested and all(reading["value"] is None for reading in result["readings"].values()):
        raise Refusal("unavailable" if online else "offline")
    return result


@asynccontextmanager
async def client():
    async with asyncio.timeout(_REQUEST_TIMEOUT), ClientSession(cookie_jar=DummyCookieJar()) as session:
        def connect(host, client_id, device_id):
            return PhilipsWaterShadow(session, None, host, client_id, device_id)

        yield PhilipsWaterApi(session), connect


async def run(request):
    async with client() as (api, connect):
        return await execute(request, api, connect)


def main():
    try:
        data = sys.stdin.buffer.read(64 * 1024 + 1)
        if len(data) > 64 * 1024:
            return {"error": "invalid"}
        request = json.loads(data)
    except (ValueError, RecursionError):
        return {"error": "invalid"}
    try:
        return {"result": asyncio.run(run(request))}
    except Refusal as error:
        return {"error": error.args[0]}
    except PhilipsWaterAuthError:
        return {"error": "credentials"}
    except (PhilipsWaterApiError, PhilipsWaterShadowError):
        return {"error": "unavailable"}
    except Exception:
        writing = isinstance(request, dict) and request.get("op") == "write"
        return {"error": "unconfirmed" if writing else "unavailable"}


if __name__ == "__main__":
    print(json.dumps(main(), separators=(",", ":"), allow_nan=False))
