"""One request over stdin, one redacted reply. No HA runtime or HA credentials."""

import asyncio
from datetime import UTC, datetime
import hashlib
import json
from pathlib import Path
import re
import sys

# Import just the stand-alone protocol implementations. Importing
# the integration package itself would also import HA's registry and services.
_CLIENT = Path(__file__).resolve().parents[1] / "home-assistant" / "custom_components" / "household_philips_water"
sys.path.insert(0, str(_CLIENT))
from api import PhilipsWaterApi, PhilipsWaterAuthError, _device_from_row, _preset_options
from shadow import PhilipsWaterShadow, PhilipsWaterShadowRejected
from aiohttp import ClientSession, DummyCookieJar


class Refusal(Exception):
    """Only internal, pre-defined error codes may cross the process boundary."""


async def _devices(api, token):
    # async_list_devices merges repeated IDs. A migration cannot assume which
    # of two rows (possibly different models or code tables) is authoritative.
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
    return {
        fingerprint: (device.device_id, row)
        for fingerprint, (device, row) in found.items()
        if device.product_type == "WaterDispenser"
    }


def _code(value):
    if type(value) is int:
        return value
    if isinstance(value, str) and re.fullmatch("[0-9]{1,9}", value):
        return int(value)
    return None


def _reading(state, options):
    # Mirror reported.py's preset_volume semantics without importing the HA
    # coordinator. Never substitute a requested value or local wall clock.
    code = _code(state.reported.get("SetOutlet"))
    matches = [ml for ml, setting in options.items() if setting == code]
    if len(matches) != 1:
        raise Refusal("unavailable")
    stamp = state.timestamps.get("SetOutlet")
    reported = None
    if stamp is not None:
        try:
            reported = datetime.fromtimestamp(stamp, UTC).isoformat()
        except (OverflowError, OSError, ValueError):
            pass
    return {"volumeMl": matches[0], "options": sorted(options), "reportedAt": reported}


async def execute(request, token, api, connect):
    op = request.get("op")
    if op == "discover" and set(request) == {"op"}:
        return [{"fingerprint": key} for key in await _devices(api, token)]
    expected = {"op", "fingerprint"}
    if op == "write":
        expected.add("volumeMl")
        if "expectedOptions" in request:
            expected.add("expectedOptions")
    if op not in ("read", "write") or set(request) != expected:
        raise Refusal("invalid")
    target = request["fingerprint"]
    if not isinstance(target, str) or not re.fullmatch("[0-9a-f]{64}", target):
        raise Refusal("invalid")
    devices = await _devices(api, token)
    if target not in devices:
        raise Refusal("missing")
    device_id, row = devices[target]
    if row.get("online") is False:
        raise Refusal("offline")
    options = {
        ml: code for ml, code in _preset_options(row)["SetOutlet"].items()
        if type(ml) is int and 1 <= ml <= 9999
    }
    ml = request.get("volumeMl")
    if not options or (op == "write" and (type(ml) is not int or ml not in options)):
        raise Refusal("unsupported")
    if "expectedOptions" in request:
        approved = request["expectedOptions"]
        if (not isinstance(approved, list) or any(type(n) is not int for n in approved)
                or sorted(options) != approved):
            raise Refusal("unsupported")
    host, client_id = await api.async_get_shadow_connection(token, device_id)
    async with connect(host, client_id, device_id) as shadow:
        before = await shadow.async_read()
        observed = _reading(before, options)
        if op == "read":
            return observed
        if _code(before.reported.get("Status")) in {3, 4}:
            raise Refusal("busy")
        if before.timestamp is None or before.version is None:
            raise Refusal("unavailable")
        if ml == observed["volumeMl"]:
            return observed
        # Acknowledging the desired state proves nothing about what the
        # dispenser reported. Only GETs may be repeated after this point.
        try:
            await shadow.async_publish_preset({"SetOutlet": options[ml]})
        except PhilipsWaterShadowRejected:
            raise Refusal("rejected") from None
        except Exception:
            raise Refusal("unconfirmed") from None
        try:
            for delay in (0, 0.5, 1):
                await asyncio.sleep(delay)
                after = await shadow.async_read()
                if (after.version is not None and after.version > before.version
                        and after.timestamps.get("SetOutlet", -1) >= before.timestamp
                        and _code(after.reported.get("SetOutlet")) == options[ml]):
                    return _reading(after, options)
        except Exception:
            raise Refusal("unconfirmed") from None
        raise Refusal("unconfirmed")


async def run(request, token):
    async with asyncio.timeout(30), ClientSession(cookie_jar=DummyCookieJar()) as session:
        api = PhilipsWaterApi(session)

        def connect(host, client_id, device_id):
            return PhilipsWaterShadow(session, None, host, client_id, device_id)

        return await execute(request, token, api, connect)


def main():
    writing = False
    try:
        token = sys.stdin.buffer.readline(8194).decode("ascii").rstrip("\n")
        if not re.fullmatch("[!-~]{1,8192}", token):
            raise Refusal("credentials")
        request = json.loads(sys.stdin.buffer.read(64 * 1024))
        writing = request.get("op") == "write"
        return {"result": asyncio.run(run(request, token))}
    except Refusal as error:
        return {"error": error.args[0]}
    except PhilipsWaterAuthError:
        return {"error": "credentials"}
    except Exception:
        return {"error": "unconfirmed" if writing else "unavailable"}


if __name__ == "__main__":
    print(json.dumps(main(), separators=(",", ":")))
