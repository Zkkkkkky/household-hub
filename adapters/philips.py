"""Compatibility worker for the original volume-only Philips trial."""

import asyncio
import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import philips_water as water

Refusal = water.Refusal


async def execute(request, token, api, connect):
    op = request.get("op")
    if op == "discover" and set(request) == {"op"}:
        return [
            {"fingerprint": key} for key, (device, _) in (await water.devices(api, token)).items()
            if device.product_type == "WaterDispenser"
        ]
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
    devices = await water.devices(api, token)
    if target not in devices or devices[target][0].product_type != "WaterDispenser":
        raise Refusal("missing")
    device, row = devices[target]
    if row.get("online") is False:
        raise Refusal("offline")
    choices = water.options(row)
    options = choices["SetOutlet"]
    ml = request.get("volumeMl")
    if not options or (op == "write" and (type(ml) is not int or ml not in options)):
        raise Refusal("unsupported")
    if "expectedOptions" in request:
        approved = request["expectedOptions"]
        if (not isinstance(approved, list) or any(type(n) is not int for n in approved)
                or sorted(options) != approved):
            raise Refusal("unsupported")
    state, status = await water.fetch_shadow(
        api, connect, token, device.device_id, choices, {"SetOutlet": ml} if op == "write" else {}
    )
    # The trial protocol cannot distinguish a last reading from a confirmation.
    if op == "write" and status not in ("updated", "already_set"):
        raise Refusal("unconfirmed")
    reading = water.preset_reading(state, "SetOutlet", options)
    if reading["value"] is None:
        raise Refusal("unavailable")
    return {"volumeMl": reading["value"], "options": reading["options"], "reportedAt": reading["reportedAt"]}


async def run(request, token):
    async with water.client() as (api, connect):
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
    except water.PhilipsWaterAuthError:
        return {"error": "credentials"}
    except Exception:
        return {"error": "unconfirmed" if writing else "unavailable"}


if __name__ == "__main__":
    print(json.dumps(main(), separators=(",", ":")))
