"""One fixed-target ONVIF PTZ operation. No credentials or SOAP in logs."""

from base64 import b64encode
from datetime import datetime, timezone
from hashlib import sha1
from http.client import HTTPConnection, HTTPException
from ipaddress import IPv4Address, IPv4Network
import json
import re
from secrets import token_bytes
import sys
import xml.etree.ElementTree as ET


LAN = tuple(map(IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
SOAP = "http://www.w3.org/2003/05/soap-envelope"
MEDIA = "http://www.onvif.org/ver10/media/wsdl"
PTZ = "http://www.onvif.org/ver20/ptz/wsdl"
TT = "http://www.onvif.org/ver10/schema"
WSS = "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-"
SPACE = "http://www.onvif.org/ver10/tptz/PanTiltSpaces/TranslationGenericSpace"
STEPS = {"left": (-0.025, 0), "right": (0.025, 0), "up": (0, 0.05), "down": (0, -0.05)}
LIMIT = 128 * 1024


class Failure(Exception):
    pass


def validate(request):
    if set(request) != {"host", "username", "password", "action"}:
        raise ValueError
    host = request["host"]
    if (not isinstance(host, str) or not any(IPv4Address(host) in network for network in LAN)
            or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,32}", request["username"])
            or not re.fullmatch(r"[^\x00-\x1f\x7f]{1,128}", request["password"])
            or request["action"] not in (*STEPS, "status", "stop")):
        raise ValueError


def envelope(request, namespace, operation, params):
    nonce = token_bytes(18)
    created = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    # WS-Security UsernameToken PasswordDigest. Only the digest goes on the wire.
    digest = sha1(nonce + created.encode("ascii") + request["password"].encode("utf-8")).digest()
    return (
        f'<s:Envelope xmlns:s="{SOAP}" xmlns:tt="{TT}" xmlns:p="{namespace}">'
        f'<s:Header><w:Security xmlns:w="{WSS}wssecurity-secext-1.0.xsd" '
        f'xmlns:u="{WSS}wssecurity-utility-1.0.xsd"><w:UsernameToken>'
        f'<w:Username>{request["username"]}</w:Username>'
        f'<w:Password Type="{WSS}username-token-profile-1.0#PasswordDigest">'
        f'{b64encode(digest).decode("ascii")}</w:Password>'
        f'<w:Nonce EncodingType="{WSS}soap-message-security-1.0#Base64Binary">'
        f'{b64encode(nonce).decode("ascii")}</w:Nonce><u:Created>{created}</u:Created>'
        '</w:UsernameToken></w:Security></s:Header>'
        f'<s:Body><p:{operation}>{params}</p:{operation}></s:Body></s:Envelope>'
    ).encode("utf-8")


def call(request, operation, params="", *, port=2020, sent=None, timeout=2.5):
    namespace, path = ((MEDIA, "/onvif/media_service") if operation == "GetProfiles"
                       else (PTZ, "/onvif/ptz_service"))
    # HTTPConnection neither follows redirects nor uses a configured HTTP proxy.
    connection = HTTPConnection(request["host"], port, timeout=timeout)
    try:
        connection.request("POST", path, envelope(request, namespace, operation, params), {
            "Content-Type": f'application/soap+xml; charset=utf-8; action="{namespace}/{operation}"',
            "Connection": "close",
        })
        if sent is not None:
            sent()
        response = connection.getresponse()
        if response.status in (401, 403):
            raise Failure("auth")
        if response.status in (404, 405):
            raise Failure("unsupported")
        data = response.read(LIMIT + 1)
    finally:
        connection.close()
    if len(data) > LIMIT or b"<!" in data or b"\x00" in data:
        raise Failure("unavailable")
    xml = ET.fromstring(data.decode("utf-8"))
    fault = xml.find(f"{{{SOAP}}}Body/{{{SOAP}}}Fault")
    if fault is not None:
        detail = " ".join(fault.itertext())
        if "NotAuthorized" in detail or "FailedAuthentication" in detail:
            raise Failure("auth")
        if "ActionNotSupported" in detail or "NoPTZProfile" in detail:
            raise Failure("unsupported")
        raise Failure("unavailable")
    reply = xml.find(f"{{{SOAP}}}Body/{{{namespace}}}{operation}Response")
    if response.status != 200 or reply is None:
        raise Failure("unavailable")
    return reply


def profile(request, *, port):
    profiles = call(request, "GetProfiles", port=port)
    nodes = {}
    for source in profiles.findall(f"{{{MEDIA}}}Profiles"):
        configuration = source.find(f"{{{TT}}}PTZConfiguration")
        if configuration is None:
            continue
        pair = source.get("token", ""), configuration.get("token", "")
        if not all(re.fullmatch(r"[\w.:-]{1,128}", token, re.ASCII) for token in pair):
            raise Failure("unsupported")
        # The main stream and its substream share one physical pan/tilt head.
        node = configuration.findtext(f"{{{TT}}}NodeToken") or pair[1]
        nodes.setdefault(node, pair)
    if len(nodes) != 1:
        raise Failure("unsupported")
    return next(iter(nodes.values()))


def supports_axes(options, tag, expected, x, y):
    for space in options.iter(f"{{{TT}}}{tag}"):
        uri = space.findtext(f"{{{TT}}}URI") or space.findtext(f"{{{TT}}}SpaceURI")
        if uri != expected:
            continue
        for axis, step in (("X", x), ("Y", y)):
            limits = space.find(f"{{{TT}}}{axis}Range")
            if limits is None:
                limits = space.find(f"{{{TT}}}{axis}range")
            if limits is None or not (float(limits.findtext(f"{{{TT}}}Min", "nan")) <= -step and
                                      float(limits.findtext(f"{{{TT}}}Max", "nan")) >= step):
                return False
        return True
    return False


def supports_step(request, configuration, *, port):
    options = call(request, "GetConfigurationOptions",
                   f"<p:ConfigurationToken>{configuration}</p:ConfigurationToken>", port=port)
    return supports_axes(options, "RelativePanTiltTranslationSpace", SPACE, 0.025, 0.05)


def authorize(source, output):
    output.write(b"READY\n")
    output.flush()
    if source.readline(8) != b"GO\n":
        raise Failure("invalid")


def perform(request, source, output, *, port):
    action = request["action"]
    token, configuration = profile(request, port=port)
    if action != "stop" and not supports_step(request, configuration, port=port):
        raise Failure("unsupported")
    if action == "status":
        return {"supported": True, "method": "relative", "axes": ["pan", "tilt"]}

    params = f"<p:ProfileToken>{token}</p:ProfileToken>"
    if action == "stop":
        operation = "Stop"
        params += "<p:PanTilt>true</p:PanTilt><p:Zoom>false</p:Zoom>"
    else:
        # A relative displacement ends on the camera without a second command.
        # Never substitute a continuous move, even when a reply is lost.
        operation = "RelativeMove"
        x, y = STEPS[action]
        params += f'<p:Translation><tt:PanTilt x="{x}" y="{y}" space="{SPACE}"/></p:Translation>'
    authorize(source, output)
    try:
        call(request, operation, params, port=port)
    except Exception:
        raise Failure("unconfirmed") from None
    return {"ok": True}


def main(source, output, *, port=2020, handler=perform):
    try:
        line = source.readline(4097)
        if len(line) > 4096:
            raise ValueError
        request = json.loads(line)
        validate(request)
    except Exception:
        reply = {"error": "invalid"}
    else:
        try:
            reply = handler(request, source, output, port=port)
        except Failure as error:
            if error.args[0] == "unsupported" and request["action"] == "status":
                reply = {"supported": False}
            else:
                reply = {"error": error.args[0]}
        except TimeoutError:
            reply = {"error": "timeout"}
        except (HTTPException, OSError):
            reply = {"error": "offline"}
        except Exception:
            reply = {"error": "unavailable"}
    output.write(json.dumps(reply, separators=(",", ":")).encode("ascii") + b"\n")


if __name__ == "__main__":
    main(sys.stdin.buffer, sys.stdout.buffer)
