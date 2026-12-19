"""One bounded ONVIF operation for the paired 酷豆丁 LAN camera."""

from pathlib import Path
import re
import sys
from threading import Timer

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    import tplink_ptz
finally:
    sys.path.pop(0)


VELOCITY = "http://www.onvif.org/ver10/tptz/PanTiltSpaces/VelocityGenericSpace"
DIRECTIONS = {"left": (-1, 0), "right": (1, 0), "up": (0, 1), "down": (0, -1)}
PULSE_SECONDS = 0.19


def seconds(value):
    match = re.fullmatch(r"PT(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?", value or "")
    if not match or not any(match.groups()):
        return float("nan")
    return 60 * float(match[1] or 0) + float(match[2] or 0)


def supports_pulse(request, configuration, port):
    options = tplink_ptz.call(request, "GetConfigurationOptions",
                              f"<p:ConfigurationToken>{configuration}</p:ConfigurationToken>", port=port)
    timeout = options.find(f".//{{{tplink_ptz.TT}}}PTZTimeout")
    if timeout is None or not (0 <= seconds(timeout.findtext(f"{{{tplink_ptz.TT}}}Min")) <= 1
                               <= seconds(timeout.findtext(f"{{{tplink_ptz.TT}}}Max"))):
        return False
    return tplink_ptz.supports_axes(options, "ContinuousPanTiltVelocitySpace", VELOCITY, 1, 1)


def perform(request, source, output, *, port):
    action = request["action"]
    token, configuration = tplink_ptz.profile(request, port=port)
    if action != "stop" and not supports_pulse(request, configuration, port):
        raise tplink_ptz.Failure("unsupported")
    if action == "status":
        return {"supported": True, "method": "continuous", "axes": ["pan", "tilt"]}

    profile = f"<p:ProfileToken>{token}</p:ProfileToken>"
    stop_body = profile + "<p:PanTilt>true</p:PanTilt><p:Zoom>false</p:Zoom>"
    stopped = False

    def stop():
        nonlocal stopped
        try:
            tplink_ptz.call(request, "Stop", stop_body, port=port, timeout=1.2)
            stopped = True
        except Exception:
            pass

    tplink_ptz.authorize(source, output)
    if action == "stop":
        stop()
    else:
        # This head acknowledges RelativeMove without changing the view.
        # Start the brake as soon as the request is sent, independent of the
        # response. PT1S bounds the move on the device if the network fails.
        x, y = DIRECTIONS[action]
        move = (profile + f'<p:Velocity><tt:PanTilt x="{x}" y="{y}" space="{VELOCITY}"/>'
                '</p:Velocity><p:Timeout>PT1S</p:Timeout>')
        brake = Timer(PULSE_SECONDS, stop)
        try:
            tplink_ptz.call(request, "ContinuousMove", move, port=port, sent=brake.start, timeout=1.2)
        except Exception:
            raise tplink_ptz.Failure("unconfirmed") from None
        finally:
            if brake.ident is not None:
                brake.join()
            if not stopped:
                # Only a stop can be sent again, never a second movement.
                stop()
                raise tplink_ptz.Failure("unconfirmed") from None
    if not stopped:
        raise tplink_ptz.Failure("unconfirmed")
    return {"ok": True}


def main(source, output):
    # The RTSP port and the control port are independent. Never accept an
    # ONVIF port, URL or movement parameters from the caller.
    tplink_ptz.main(source, output, port=10000, handler=perform)


if __name__ == "__main__":
    main(sys.stdin.buffer, sys.stdout.buffer)
