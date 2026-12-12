"""Read and control a selected robot through the Ecovacs Open Platform."""

from dataclasses import dataclass
import re
from typing import Any
from unicodedata import normalize

from aiohttp import ClientError, ClientSession, ClientTimeout

_GATEWAY = "https://open.ecovacs.cn/robot/skill"
_TIMEOUT = ClientTimeout(total=12)
_TARGET_FIELDS = ("nick", "name", "deviceName")
_DATA_PATHS = (
    ("data", "ctl", "data"),
    ("ctl", "data"),
    ("data", "data"),
    ("resp", "body", "data"),
)
_KEY_MENTION = re.compile(r"(?<![a-z0-9])ak(?![a-z0-9])|access[ _-]?key|访问密钥")
_KEY_REJECTION = re.compile(
    r"invalid|incorrect|missing|expired|revoked|not found|unauthorized|"
    r"无效|错误|不存在|过期|缺失|不合法|未授权|校验失败"
)
_RETURNING = {"goCharging", "goEmptying", "goWashing", "goDrying", "goSelfCleaning"}
_LEGACY_CLEAN_ACTIVITY = {"s": "cleaning", "p": "paused", "h": "idle"}
_LEGACY_CHARGE_ACTIVITY = {"g": "returning", "gp": "paused", "sc": "docked"}
# CloudCtl commands from ecovacs-ai/ecovacs-skills-deebot-control, scripts/ecovacs.py.
# Start a new whole-home sweep and mop only for an explicit start, never on resume.
_CONTROL_COMMANDS = {
    "start": ("Clean", {"act": "s", "type": "auto", "workMode": 0}),
    "resume": ("Clean", {"act": "r"}),
    "pause": ("Clean", {"act": "p"}),
    "stop": ("Clean", {"act": "h"}),
    "return_to_base": ("Charge", {"act": "go"}),
    "stop_return": ("Charge", {"act": "stopGo"}),
}


class EcovacsApiError(Exception):
    """The gateway request or response could not be used."""


class EcovacsAuthError(EcovacsApiError):
    """Ecovacs explicitly rejected the access key."""


class _CommandRejected(EcovacsApiError):
    """The gateway returned a command-level error."""

    def __init__(self, code: int | None) -> None:
        super().__init__("Ecovacs rejected the robot command")
        self.code = code


@dataclass(frozen=True)
class Robot:
    """A discoverable robot identified by its nickname within the account."""

    nickname: str
    model: str | None


@dataclass(frozen=True)
class CommandError:
    """Safe diagnostic fields from a failed Ecovacs read."""

    operation: str
    code: int | None


@dataclass(frozen=True)
class RobotState:
    """The most recent activity and battery fields returned by the robot."""

    activity: str | None
    battery: int | None
    errors: tuple[CommandError, ...] = ()


def _normalized(text: str) -> str:
    return normalize("NFKC", text).strip().casefold()


def _field(row: dict[str, Any], name: str) -> str | None:
    value = row.get(name)
    return value if isinstance(value, str) and value.strip() else None


def _zero(code: object) -> bool:
    return (type(code) is int and code == 0) or code == "0"


def _key_rejected(response: object) -> bool:
    if not isinstance(response, dict) or _zero(response.get("code")):
        return False
    message = _field(response, "msg")
    if message is None:
        return False
    message = message.strip().casefold()
    if message.rstrip(".") == "ak is required":
        return True
    return bool(_KEY_MENTION.search(message) and _KEY_REJECTION.search(message))


def _check_command_result(data: dict[str, Any]) -> None:
    errno = data.get("errno")
    if errno is None or _zero(errno):
        errno = data.get("code")
    if data.get("ret") == "fail" or (errno is not None and not _zero(errno)):
        if isinstance(errno, str) and re.fullmatch(r"[+-]?[0-9]{1,10}", errno):
            errno = int(errno)
        code = (
            errno
            if type(errno) is int and errno != 0 and -(2**31) <= errno < 2**31
            else None
        )
        raise _CommandRejected(code)


def _command_data(root: object) -> dict[str, Any]:
    if not isinstance(root, dict):
        raise EcovacsApiError("Ecovacs returned an invalid robot response")
    _check_command_result(root)
    for path in _DATA_PATHS:
        data = root
        for key in path:
            child = data.get(key)
            if not isinstance(child, dict):
                break
            _check_command_result(child)
            data = child
        else:
            return data
    return root


def _activity(data: dict[str, Any]) -> str | None:
    """Keep explicit charging distinct from docking until the HA entity maps it."""
    station = data.get("stationState")
    station_state = _field(station, "state") if isinstance(station, dict) else None
    if station_state in _RETURNING:
        return "returning"
    if station_state == "charging":
        return "charging"
    if station_state in {"charged", "docked"}:
        return "docked"

    robot = data.get("robotState")
    state = _field(robot, "state") if isinstance(robot, dict) else None
    if state == "cleaning":
        return "paused" if data.get("paused") in (1, "1") else "cleaning"
    if state in {"idle", "docked", "returning", "paused"}:
        return state

    # GetWorkState can also report the legacy fields in the same response.
    charge = _field(data, "chargeSt")
    if charge == "charging":
        return "charging"
    if charge == "wc":
        # Wire charging does not establish physical docking.
        return None
    if charge in _LEGACY_CHARGE_ACTIVITY:
        return _LEGACY_CHARGE_ACTIVITY[charge]
    return _LEGACY_CLEAN_ACTIVITY.get(_field(data, "cleanSt") or "")


def _battery(data: dict[str, Any]) -> int | None:
    for name in ("value", "power"):
        value = data.get(name)
        if isinstance(value, str) and re.fullmatch(r"[0-9]{1,3}", value):
            value = int(value)
        if type(value) is int and 0 <= value <= 100:
            return value
    return None


class EcovacsApi:
    """Access one account using its Open Platform access key."""

    def __init__(
        self, session: ClientSession, access_key: str, proxy: str | None
    ) -> None:
        self._session = session
        self._access_key = access_key.strip()
        self._proxy = proxy

    async def _post(self, path: str, body: dict[str, Any]) -> object:
        try:
            async with self._session.post(
                f"{_GATEWAY}/{path}",
                json={"ak": self._access_key, **body},
                headers={"Accept": "application/json"},
                proxy=self._proxy,
                timeout=_TIMEOUT,
                allow_redirects=False,
                raise_for_status=False,
                ssl=True,
            ) as response:
                if response.status == 401:
                    raise EcovacsAuthError("Ecovacs rejected the access key")
                if not 200 <= response.status < 300 and response.status not in (400, 403):
                    raise EcovacsApiError("Ecovacs gateway did not accept the request")
                payload = await response.json(content_type=None)
                if _key_rejected(payload):
                    raise EcovacsAuthError("Ecovacs rejected the access key")
                if response.status >= 400:
                    raise EcovacsApiError("Ecovacs gateway refused the request")
        except (ClientError, TimeoutError):
            raise EcovacsApiError("Could not reach the Ecovacs gateway") from None
        except ValueError:
            raise EcovacsApiError("Ecovacs returned an invalid gateway response") from None

        if not isinstance(payload, dict) or not _zero(payload.get("code")):
            raise EcovacsApiError("Ecovacs gateway reported a failed request")
        return payload.get("data")

    async def list_devices(self) -> list[Robot]:
        """List robots that can be targeted unambiguously by their full nickname."""
        data = await self._post("deviceList", {})
        if not isinstance(data, list) or any(not isinstance(row, dict) for row in data):
            raise EcovacsApiError("Ecovacs returned an invalid device list")

        # CloudCtl matches a substring of a nickname or a name on the server.
        # Check every listed device, including those without a usable nickname.
        targets = [
            {_normalized(value) for name in _TARGET_FIELDS if (value := _field(row, name))}
            for row in data
        ]
        robots = []
        for index, row in enumerate(data):
            nickname = _field(row, "nick")
            if nickname is None:
                continue
            query = _normalized(nickname)
            if any(
                query in name
                for other, names in enumerate(targets)
                if other != index
                for name in names
            ):
                continue
            model = _field(row, "deviceName") or _field(row, "model")
            robots.append(Robot(nickname, model))
        return robots

    async def _ensure_target(self, robot: Robot) -> None:
        if robot not in await self.list_devices():
            raise EcovacsApiError(
                "The configured Ecovacs robot is no longer uniquely identifiable"
            )

    async def _command(
        self, robot: Robot, command: str, data: dict[str, Any]
    ) -> dict[str, Any]:
        return _command_data(
            await self._post(
                "ctl",
                {"nickName": robot.nickname, "ctl": {"cmd": command, "data": data}},
            )
        )

    async def control(self, robot: Robot, action: str) -> None:
        """Submit a single allowlisted command. Never replay an uncertain write."""
        if action not in _CONTROL_COMMANDS:
            raise EcovacsApiError("Unsupported Ecovacs control action")
        # CloudCtl resolves a nickname by substring. Revalidate before every write.
        await self._ensure_target(robot)
        command, data = _CONTROL_COMMANDS[action]
        result = await self._command(robot, command, data)
        # The outer gateway code alone only confirms transport to the gateway.
        code = result.get("code")
        if not _zero(result.get("errno") if code is None else code):
            raise EcovacsApiError("Ecovacs did not confirm the robot command")

    async def read_state(self, robot: Robot) -> RobotState:
        """Read activity and battery without issuing movement commands."""
        await self._ensure_target(robot)
        responses: dict[str, dict[str, Any]] = {}
        errors = []
        for command in ("GetWorkState", "GetBatteryInfo"):
            try:
                responses[command] = await self._command(robot, command, {})
            except _CommandRejected as error:
                errors.append(CommandError(command, error.code))
        return RobotState(
            _activity(responses.get("GetWorkState", {})),
            _battery(responses.get("GetBatteryInfo", {})),
            tuple(errors),
        )
