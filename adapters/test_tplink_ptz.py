"""Synthetic ONVIF PTZ responses. No network or real camera is used."""

from base64 import b64decode
from hashlib import sha1
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch
import xml.etree.ElementTree as ET

with patch.object(sys, "path", [str(Path(__file__).resolve().parent), *sys.path]):
    import tplink_ptz as camera
    import kudouding_ptz


CONFIG = {"host": "192.168.1.20", "username": "admin", "password": "fake密码/?@"}
PROFILES = "".join(
    f'<m:Profiles token="{name}"><t:PTZConfiguration token="configuration">'
    '<t:NodeToken>head</t:NodeToken></t:PTZConfiguration></m:Profiles>' for name in ("main", "sub")
)
RANGE = "<t:Min>-1</t:Min><t:Max>1</t:Max>"
OPTIONS = (
    "<p:PTZConfigurationOptions><t:Spaces><t:RelativePanTiltTranslationSpace>"
    f"<t:URI>{camera.SPACE}</t:URI><t:XRange>{RANGE}</t:XRange><t:YRange>{RANGE}</t:YRange>"
    "</t:RelativePanTiltTranslationSpace></t:Spaces></p:PTZConfigurationOptions>"
)
PULSE_OPTIONS = (OPTIONS.replace("RelativePanTiltTranslationSpace", "ContinuousPanTiltVelocitySpace")
                 .replace(camera.SPACE, kudouding_ptz.VELOCITY)
                 .replace("</t:Spaces>", "</t:Spaces><t:PTZTimeout><t:Min>PT1S</t:Min>"
                          "<t:Max>PT100S</t:Max></t:PTZTimeout>"))


def response(op, inner=""):
    prefix = "m" if op == "GetProfiles" else "p"
    return (
        f'<s:Envelope xmlns:s="{camera.SOAP}" xmlns:t="{camera.TT}" '
        f'xmlns:m="{camera.MEDIA}" xmlns:p="{camera.PTZ}">'
        f'<s:Body><{prefix}:{op}Response>{inner}</{prefix}:{op}Response></s:Body></s:Envelope>'
    ).encode()


class PtzTests(unittest.TestCase):
    def run_action(self, action, replies, go=True, *, worker=camera, **config):
        body = json.dumps({**CONFIG, "action": action, **config}).encode() + b"\n"
        source = io.BytesIO(body + (b"GO\n" if go else b""))
        output = io.BytesIO()
        with patch.object(camera, "HTTPConnection") as http:
            connection = http.return_value

            def prepare(reply):
                if isinstance(reply, Exception):
                    return reply
                if isinstance(reply, int):
                    return MagicMock(status=reply)
                return MagicMock(status=200, read=MagicMock(return_value=reply))

            connection.getresponse.side_effect = [prepare(reply) for reply in replies]
            worker.main(source, output)
            for call in http.call_args_list:
                self.assertEqual(call.args, (CONFIG["host"], 10000 if worker is kudouding_ptz else 2020))
                self.assertGreater(call.kwargs["timeout"], 0)
            attempts = [call.args for call in connection.request.call_args_list]
            self.assertEqual(connection.close.call_count, len(attempts))
        self.assertNotIn(CONFIG["password"], output.getvalue().decode())
        self.assertNotIn(b"main", output.getvalue())
        lines = output.getvalue().splitlines()
        return json.loads(lines[-1]), attempts, lines[:-1]

    def test_kudouding_uses_the_single_head_across_four_profiles_and_its_own_port(self):
        profiles = "".join(
            f'<m:Profiles token="PROFILE_{i:03}"><t:PTZConfiguration token="common">'
            '<t:NodeToken>shared</t:NodeToken></t:PTZConfiguration></m:Profiles>' for i in range(4)
        )
        read = response("GetProfiles", profiles)
        spaces = response("GetConfigurationOptions", PULSE_OPTIONS)
        for action, replies in (("status", [read, spaces]), ("left", [read, spaces, response("ContinuousMove"), response("Stop")]),
                                ("stop", [read, response("Stop")])):
            result, attempts, handshake = self.run_action(action, replies, worker=kudouding_ptz)
            self.assertEqual(len(attempts), len(replies))
            self.assertEqual(attempts[0][1], "/onvif/media_service")
            self.assertTrue(all(req[1] == "/onvif/ptz_service" for req in attempts[1:]))
            if action == "status":
                self.assertEqual(result, {"supported": True, "method": "continuous", "axes": ["pan", "tilt"]})
                self.assertEqual(handshake, [])
                self.assertTrue(all("/Get" in req[3]["Content-Type"] for req in attempts))
            else:
                self.assertEqual(result, {"ok": True})
                self.assertEqual(handshake, [b"READY"])
                self.assertIn(b">PROFILE_000<", attempts[-1][2])
                self.assertNotIn(b"ContinuousMove", attempts[-1][2])
                _, cancelled, _ = self.run_action(action, replies, go=False, worker=kudouding_ptz)
                self.assertEqual(len(cancelled), 1 if action == "stop" else 2)
        for change in ({"host": "127.0.0.1"}, {"port": 2020}, {"endpoint": "other"}):
            self.assertEqual(self.run_action("up", [], worker=kudouding_ptz, **change), ({"error": "invalid"}, [], []))
        ambiguous = response("GetProfiles", profiles.replace("shared", "other", 1))
        result, attempted, handshake = self.run_action("left", [ambiguous], worker=kudouding_ptz)
        self.assertEqual((result, len(attempted), handshake), ({"error": "unsupported"}, 1, []))

    def test_kudouding_only_pulses_with_both_velocity_and_one_second_timeout(self):
        read = response("GetProfiles", PROFILES)
        for options in (OPTIONS, PULSE_OPTIONS.replace("PT1S", "PT2S"),
                        PULSE_OPTIONS.replace("PT100S", "invalid"), PULSE_OPTIONS.replace(">-1<", ">0<")):
            replies = [read, response("GetConfigurationOptions", options)]
            result, attempts, handshake = self.run_action("up", replies, worker=kudouding_ptz)
            self.assertEqual((result, len(attempts), handshake), ({"error": "unsupported"}, 2, []))
            self.assertEqual(self.run_action("status", replies, worker=kudouding_ptz)[0], {"supported": False})
        for action, xy in (("left", (-1, 0)), ("right", (1, 0)), ("up", (0, 1)), ("down", (0, -1))):
            replies = [read, response("GetConfigurationOptions", PULSE_OPTIONS),
                       response("ContinuousMove"), response("Stop")]
            result, attempts, handshake = self.run_action(action, replies, worker=kudouding_ptz)
            self.assertEqual((result, handshake), ({"ok": True}, [b"READY"]))
            xml = ET.fromstring(attempts[2][2])
            self.assertEqual(xml.findtext(".//{*}Timeout"), "PT1S")
            axis = xml.find(".//{*}Velocity/{*}PanTilt")
            self.assertEqual((int(axis.get("x")), int(axis.get("y"))), xy)
            self.assertEqual(axis.get("space"), kudouding_ptz.VELOCITY)
            self.assertEqual(ET.fromstring(attempts[3][2]).findtext(".//{*}Stop/{*}PanTilt"), "true")

    def test_kudouding_lost_motion_reply_still_brakes_and_never_repeats_movement(self):
        prefix = [response("GetProfiles", PROFILES), response("GetConfigurationOptions", PULSE_OPTIONS)]
        for tail in ([TimeoutError(), response("Stop")], [401, response("Stop")],
                     [response("ContinuousMove"), TimeoutError(), response("Stop")]):
            result, attempts, _ = self.run_action("up", prefix + tail, worker=kudouding_ptz)
            self.assertEqual(result, {"error": "unconfirmed"})
            self.assertEqual(len(attempts), 2 + len(tail))
            self.assertEqual(sum(b"ContinuousMove" in req[2] for req in attempts), 1)
            self.assertTrue(all(b"<p:Stop>" in req[2] for req in attempts[3:]))

    def test_status_authenticates_per_request_and_does_not_move(self):
        status, attempts, handshake = self.run_action(
            "status", [response("GetProfiles", PROFILES), response("GetConfigurationOptions", OPTIONS)])
        self.assertEqual(status, {"supported": True, "method": "relative", "axes": ["pan", "tilt"]})
        self.assertEqual(handshake, [])
        self.assertEqual([a[1] for a in attempts], ["/onvif/media_service", "/onvif/ptz_service"])
        nonces = set()
        for verb, _, body, headers in attempts:
            self.assertEqual(verb, "POST")
            self.assertIn("/Get", headers["Content-Type"])
            self.assertNotIn(CONFIG["password"].encode(), body)
            xml = ET.fromstring(body)
            nonce = b64decode(xml.findtext(".//{*}Nonce"))
            created = xml.findtext(".//{*}Created").encode()
            digest = sha1(nonce + created + CONFIG["password"].encode()).digest()
            self.assertEqual(b64decode(xml.findtext(".//{*}Password")), digest)
            nonces.add(nonce)
        self.assertEqual(len(nonces), 2)
        self.assertIn(b">configuration<", attempts[-1][2])

    def test_single_signed_relative_step_only_after_go_and_stop_without_discovery_of_spaces(self):
        for action, expected in (("left", (-0.025, 0)), ("right", (0.025, 0)),
                                 ("up", (0, 0.05)), ("down", (0, -0.05)), ("stop", None)):
            op = "RelativeMove" if expected else "Stop"
            replies = [response("GetProfiles", PROFILES)]
            if expected:
                replies.append(response("GetConfigurationOptions", OPTIONS))
            replies.append(response(op))
            result, attempts, handshake = self.run_action(action, replies)
            self.assertEqual(result, {"ok": True})
            self.assertEqual(handshake, [b"READY"])
            self.assertEqual(len(attempts), len(replies))
            xml = ET.fromstring(attempts[-1][2])
            self.assertEqual(xml.findtext(".//{*}ProfileToken"), "main")
            move = xml.find(".//{*}PanTilt")
            if expected:
                self.assertEqual((float(move.get("x")), float(move.get("y"))), expected)
                self.assertEqual(move.get("space"), camera.SPACE)
            else:
                self.assertEqual(move.text, "true")
                self.assertEqual(xml.findtext(".//{*}Zoom"), "false")
            _, cancelled, _ = self.run_action(action, replies, go=False)
            self.assertEqual(len(cancelled), len(replies) - 1)

    def test_ambiguous_profiles_or_unbounded_spaces_never_move(self):
        for options in ("", OPTIONS.replace("RelativePanTiltTranslationSpace", "ContinuousPanTiltVelocitySpace"),
                        OPTIONS.replace(camera.SPACE, "other"), OPTIONS.replace(">-1<", ">0<")):
            replies = [response("GetProfiles", PROFILES), response("GetConfigurationOptions", options)]
            result, attempts, handshake = self.run_action("left", replies)
            self.assertEqual(result, {"error": "unsupported"})
            self.assertEqual(len(attempts), 2)
            self.assertEqual(handshake, [])
            self.assertEqual(self.run_action("status", replies)[0], {"supported": False})
        for invalid in ("", PROFILES.replace("head", "second", 1), PROFILES.replace("main", "not&amp;valid")):
            result, attempts, _ = self.run_action("left", [response("GetProfiles", invalid)])
            self.assertEqual(result, {"error": "unsupported"})
            self.assertEqual(len(attempts), 1)

    def test_reject_invalid_target_and_custom_actions(self):
        for action, config in (("move", {}), ("left", {"source": "evil"}), ("up", {"host": "127.0.0.1"}),
                               ("right", {"port": 555}), ("down", {"host": "example.net"}), ("status", {"host": "8.8.8.8"})):
            self.assertEqual(self.run_action(action, [], **config), ({"error": "invalid"}, [], []))

    def test_redacted_errors_and_no_retries_for_uncertain_commands(self):
        for reply, error in ((401, "auth"), (TimeoutError(), "timeout"), (ConnectionError(), "offline"),
                             (b"<invalid>", "unavailable"), (b"<!DOCTYPE s>", "unavailable"),
                             (b"x" * (camera.LIMIT + 1), "unavailable")):
            result, attempts, _ = self.run_action("status", [reply])
            self.assertEqual(result, {"error": error})
            self.assertEqual(len(attempts), 1)
        replies = [response("GetProfiles", PROFILES), response("GetConfigurationOptions", OPTIONS),
                   TimeoutError(CONFIG["password"])]
        result, attempts, _ = self.run_action("up", replies)
        self.assertEqual(result, {"error": "unconfirmed"})
        self.assertEqual(len(attempts), 3)


if __name__ == "__main__":
    unittest.main()
