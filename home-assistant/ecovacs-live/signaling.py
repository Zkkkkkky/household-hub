"""Handle Kinesis control messages and end the first-frame wait on shutdown."""

import asyncio
import re


async def handle_control(live, message: dict) -> bool:
    """Consume control events before checking for a media message payload."""
    if not isinstance(message, dict):
        return False
    kind = str(message.get("messageType") or message.get("action") or "").upper()
    if kind == "STATUS_RESPONSE":
        response = message.get("statusResponse")
        if not isinstance(response, dict):
            response = {}
        code = response.get("statusCode")
        code = str(code) if type(code) in (int, str) else ""
        if re.fullmatch(r"2[0-9]{2}", code):
            return True
        if not code and response.get("success") is True:
            return True
        # Never pass through descriptions, identifiers or arbitrary server text.
        if not re.fullmatch(r"[45][0-9]{2}", code):
            code = "unknown"
        error = f"kvs_status={code}"
    elif kind == "GO_AWAY":
        error = "kvs_go_away"
    elif kind == "RECONNECT_ICE_SERVER":
        error = "kvs_reconnect"
    else:
        return False

    live.error = error
    live.status = "error"
    live.stop_event.set()
    return True


async def ready_for_offer(live, earliest: float) -> bool:
    """Let the robot wake while setting up Kinesis. Never send a second offer."""
    remaining = earliest - asyncio.get_running_loop().time()
    if remaining > 0:
        try:
            await asyncio.wait_for(live.stop_event.wait(), remaining)
        except asyncio.TimeoutError:
            pass
    return not live.stop_event.is_set()


async def wait_for_frame(live, timeout: float, *, answer_timeout: float | None = None) -> bool:
    """Wait for one frame or shutdown, giving shutdown priority on a tie."""
    frame = asyncio.create_task(live.first_frame_event.wait())
    stop = asyncio.create_task(live.stop_event.wait())
    try:
        deadline = asyncio.get_running_loop().time() + timeout
        if answer_timeout is not None and answer_timeout < timeout:
            done, _ = await asyncio.wait(
                (frame, stop), timeout=answer_timeout, return_when=asyncio.FIRST_COMPLETED
            )
            # Once the robot responds, keep the full budget for ICE and decoding.
            if not done and live.pc is not None and live.pc.signalingState == "have-local-offer":
                raise asyncio.TimeoutError
        done, _ = await asyncio.wait(
            (frame, stop), timeout=max(0, deadline - asyncio.get_running_loop().time()),
            return_when=asyncio.FIRST_COMPLETED,
        )
    finally:
        frame.cancel()
        stop.cancel()
        await asyncio.gather(frame, stop, return_exceptions=True)
    if live.stop_event.is_set() or stop in done:
        return False
    if frame not in done:
        raise asyncio.TimeoutError
    return True
