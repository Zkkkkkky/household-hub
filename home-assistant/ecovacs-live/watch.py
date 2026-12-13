"""Keep ECOVACS watch IDs private and scoped to a single live connection."""

import json
import logging
import time

_LOGGER = logging.getLogger(__name__)


class Watch:
    """Pair end_watch with the authenticated start_watch that issued the ID."""

    def __init__(self, http, portal, sid, params, headers, sign):
        self._http = http
        self._url = portal.rstrip("/") + "/api/appsvr/akvs/end_watch"
        self._params = {key: params[key] for key in ("videoTrackId", "lang", "plat", "av")}
        self._params["sid"] = str(sid)
        self._headers = dict(headers)
        self._sign = sign

    async def close(self):
        # Stop, timeout and unload may race. Do not end any other viewer.
        if self._http is None:
            return
        http, self._http = self._http, None
        timestamp = str(int(time.time() * 1000))
        headers, self._headers = self._headers, {}
        params, self._params = self._params, {}
        headers.update(ts=timestamp, sign=self._sign(timestamp))
        reason = "unconfirmed"
        try:
            async with http.get(
                self._url, params=params, headers=headers, timeout=10, allow_redirects=False
            ) as response:
                data = await response.read()
                if 200 <= response.status < 300:
                    if not data:
                        return
                    result = json.loads(data)
                    if isinstance(result, dict) and result.get("ret") == "ok":
                        return
                    if isinstance(result, dict) and result.get("ret") == "fail":
                        reason = "rejected"
                elif type(response.status) is int and 300 <= response.status <= 599:
                    reason = f"http_{response.status}"
        except TimeoutError:
            reason = "timeout"
        except ValueError:
            reason = "invalid_response"
        except Exception:
            # Exceptions may include the signed request URL. Never log these.
            reason = "request_failed"
        _LOGGER.warning("ECOVACS did not confirm closing the cloud video session (%s)", reason)


def ping_result(status, raw):
    """Report only a bounded status. An empty HTTP 200 is not a robot ACK."""
    if status != 200:
        return "rejected"
    try:
        reply = json.loads(raw)
        if isinstance(reply, dict) and reply.get("ret") == "fail":
            return "rejected"
        if isinstance(reply, dict) and "resp" in reply:
            reply = reply["resp"]
            if isinstance(reply, str):
                reply = json.loads(reply)
        body = reply.get("body") if isinstance(reply, dict) else None
        if isinstance(body, dict):
            code = body.get("code")
            if type(code) in (int, str) and str(code).isdecimal():
                return "ok" if int(code) == 0 else "rejected"
    except (TypeError, ValueError):
        pass
    return "unknown"


def is_x1_omni(robot):
    """Use product metadata only, never the household's nickname or serial."""
    return any(
        " ".join(str(robot.get(key, "")).upper().split()) in ("DEEBOT X1 OMNI", "X1 OMNI")
        for key in ("device_name", "deviceName", "model")
    )


def x1_offer(sdp):
    """Use aiortc's supported codecs and consistent extension IDs on both tracks."""
    header, marker, video = sdp.partition("m=video ")
    if not marker or "a=recvonly" not in video or "\nm=" in video:
        raise ValueError("Unexpected X1 video section")
    # A receive-only stream has no outgoing source. Avoid advertising dummy
    # sender identifiers from the local peer to the robot's media parser.
    lines = [
        line for line in video.splitlines()
        if not line.startswith(("a=ssrc:", "a=ssrc-group:", "a=msid:"))
    ]
    return header + marker + "\r\n".join(lines) + "\r\n"
