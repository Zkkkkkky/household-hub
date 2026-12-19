"""Read a Philips Water Health AWS IoT shadow and update its presets.

The vendor app uses MQTT 3.1.1 over a short-lived signed WebSocket URL.
Wire fields: https://github.com/hlhk2017/deerma_water/blob/
109c541e777b69e1566acd09e62ffe3a572e081f/custom_components/mqtt_client.py
"""

from asyncio import Lock, timeout
from contextlib import AsyncExitStack, suppress
from dataclasses import dataclass, field
import json
import re
from secrets import token_hex
from types import TracebackType
from typing import Any, Self

from aiohttp import (
    ClientError,
    ClientHandlerType,
    ClientRequest,
    ClientResponse,
    ClientSession,
    ClientTimeout,
    ClientWebSocketResponse,
    ClientWSTimeout,
    DummyCookieJar,
    WSMsgType,
)
from yarl import URL

_BROKER = "a2aicb1gn58zew.ats.iot.cn-north-1.amazonaws.com.cn"
_DEVICE_ID = re.compile(r"[a-zA-Z0-9_:-][a-zA-Z0-9._:-]{0,127}\Z")
_PRESETS = frozenset({"SetTemp", "SetOutlet"})
_MAX_PACKET_SIZE = 64 * 1024
_CONNECT_TIMEOUT = 10
_SUBSCRIBE_TIMEOUT = 4
_RESPONSE_TIMEOUT = 6
_TRANSPORT_ERRORS = (ClientError, OSError, RuntimeError)


class PhilipsWaterShadowError(Exception):
    """The device shadow could not be reached or safely used."""


class PhilipsWaterShadowRejected(PhilipsWaterShadowError):
    """The shadow service explicitly declined this operation."""


class PhilipsWaterShadowUnconfirmed(PhilipsWaterShadowError):
    """A preset update may have reached the shadow service without acknowledgement."""


@dataclass(frozen=True)
class ShadowState:
    """Device-reported fields and their AWS IoT timestamps, in Epoch seconds."""

    reported: dict[str, Any]
    timestamps: dict[str, int]
    version: int | None
    timestamp: int | None
    pending_presets: dict[str, int] = field(default_factory=dict)


def _broker_url(host: str) -> URL:
    try:
        url = URL(host, encoded=True)
        valid = (
            url.scheme == "wss"
            and url.raw_host == _BROKER
            and url.port == 443
            and url.raw_path == "/mqtt"
            and bool(url.raw_query_string)
            and url.user is None
            and url.password is None
            and not url.fragment
            and all(33 <= ord(character) <= 126 for character in host)
        )
    except (TypeError, ValueError):
        valid = False
    if not valid:
        raise PhilipsWaterShadowError("Philips Water Health returned an invalid MQTT endpoint")
    return url


async def _reject_redirects(
    request: ClientRequest, handler: ClientHandlerType
) -> ClientResponse:
    response = await handler(request)
    if 300 <= response.status < 400:
        response.close()
        raise PhilipsWaterShadowError("The Philips Water Health MQTT endpoint redirected")
    return response


def _mqtt_text(value: str) -> bytes:
    encoded = value.encode("utf-8")
    return len(encoded).to_bytes(2, "big") + encoded


def _mqtt_packet(header: int, body: bytes) -> bytes:
    length = len(body)
    prefix = bytearray([header])
    while length >= 128:
        prefix.append((length % 128) | 128)
        length //= 128
    prefix.append(length)
    return bytes(prefix) + body


def _packet_bounds(buffer: bytearray) -> tuple[int, int] | None:
    """Return the body bounds when the MQTT fixed header is complete."""
    length = 0
    for index, byte in enumerate(buffer[1:5]):
        length |= (byte & 127) << (index * 7)
        if byte < 128:
            if length > _MAX_PACKET_SIZE:
                raise PhilipsWaterShadowError("The device sent an oversized MQTT packet")
            start = index + 2
            return start, start + length
    if len(buffer) >= 5:
        raise PhilipsWaterShadowError("The device sent an invalid MQTT header")
    return None


def _mapping(value: object, field: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    result = value.get(field)
    return result if isinstance(result, dict) else {}


def _nonnegative_int(value: object) -> int | None:
    return value if type(value) is int and value >= 0 else None


class PhilipsWaterShadow:
    """A one-shot MQTT connection scoped to the chosen device and fixed broker."""

    def __init__(
        self,
        session: ClientSession,
        proxy: str | None,
        host: str,
        client_id: str,
        device_id: str,
    ) -> None:
        self._url = _broker_url(host)
        if _DEVICE_ID.fullmatch(device_id) is None:
            raise PhilipsWaterShadowError("Philips Water Health returned an invalid MQTT device")
        if not isinstance(client_id, str) or not 1 <= len(client_id) <= 128:
            raise PhilipsWaterShadowError("Philips Water Health returned an invalid MQTT client")
        if re.fullmatch(r"[!-~]+", client_id) is None:
            raise PhilipsWaterShadowError("Philips Water Health returned an invalid MQTT client")
        self._session = session
        self._proxy = proxy
        self._client_id = client_id
        self._device_id = device_id
        self._topic_prefix = f"$aws/things/{device_id}/shadow"
        self._contexts = AsyncExitStack()
        self._socket: ClientWebSocketResponse | None = None
        self._buffer = bytearray()
        self._subscribed: set[str] = set()
        self._request_lock = Lock()

    async def __aenter__(self) -> Self:
        connector = self._session.connector
        if connector is None or connector.closed:
            raise PhilipsWaterShadowError("The Home Assistant connection is unavailable")
        try:
            async with timeout(_CONNECT_TIMEOUT):
                # ws_connect otherwise follows HTTP redirects. Preserve both the
                # HA connector and the signed query without sending auth cookies.
                session = await self._contexts.enter_async_context(
                    ClientSession(
                        connector=connector,
                        connector_owner=False,
                        cookie_jar=DummyCookieJar(),
                        middlewares=(_reject_redirects,),
                        timeout=ClientTimeout(total=_CONNECT_TIMEOUT),
                    )
                )
                self._socket = await self._contexts.enter_async_context(
                    session.ws_connect(
                        self._url,
                        protocols=("mqtt",),
                        proxy=self._proxy,
                        ssl=True,
                        max_msg_size=_MAX_PACKET_SIZE,
                        timeout=ClientWSTimeout(ws_close=1),
                    )
                )
                if self._socket.protocol != "mqtt":
                    raise PhilipsWaterShadowError("The MQTT broker did not negotiate MQTT")
                # Clean session, no MQTT username/password, 60-second keepalive.
                await self._send(
                    0x10, b"\x00\x04MQTT\x04\x02\x00\x3c" + _mqtt_text(self._client_id)
                )
                header, ack = await self._receive()
                if header != 0x20 or len(ack) != 2 or ack[0] != 0:
                    raise PhilipsWaterShadowError("The MQTT connection response was invalid")
                if ack[1] != 0:
                    raise PhilipsWaterShadowRejected("The MQTT broker declined the connection")
        except _TRANSPORT_ERRORS:
            await self._close()
            raise PhilipsWaterShadowError("Could not connect to the Philips Water Health MQTT broker") from None
        except BaseException:
            await self._close()
            raise
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self._close()

    async def _close(self) -> None:
        self._socket = None
        self._buffer.clear()
        self._subscribed.clear()
        with suppress(*_TRANSPORT_ERRORS):
            await self._contexts.aclose()

    async def _send(self, header: int, body: bytes) -> None:
        if self._socket is None or self._socket.closed:
            raise PhilipsWaterShadowError("The Philips Water Health MQTT connection is closed")
        await self._socket.send_bytes(_mqtt_packet(header, body))

    async def _receive(self) -> tuple[int, bytes]:
        if self._socket is None:
            raise PhilipsWaterShadowError("The Philips Water Health MQTT connection is closed")
        while True:
            bounds = _packet_bounds(self._buffer)
            if bounds is not None:
                start, end = bounds
                if end <= len(self._buffer):
                    result = self._buffer[0], bytes(self._buffer[start:end])
                    del self._buffer[:end]
                    return result
            message = await self._socket.receive()
            if message.type != WSMsgType.BINARY or not message.data:
                raise PhilipsWaterShadowError("The Philips Water Health MQTT connection stopped")
            self._buffer.extend(message.data)

    async def _subscribe(self, topic: str) -> None:
        if topic in self._subscribed:
            return
        # Only one subscription operation is in flight at a time on this socket.
        packet_id = b"\x00\x01"
        body = (
            packet_id
            + _mqtt_text(f"{topic}/accepted") + b"\x00"
            + _mqtt_text(f"{topic}/rejected") + b"\x00"
        )
        async with timeout(_SUBSCRIBE_TIMEOUT):
            await self._send(0x82, body)
            while True:
                header, payload = await self._receive()
                if header == 0x90 and payload[:2] == packet_id:
                    grants = payload[2:]
                    if len(grants) != 2 or not all(grant in {0, 0x80} for grant in grants):
                        raise PhilipsWaterShadowError("The MQTT subscription response was invalid")
                    if 0x80 in grants:
                        raise PhilipsWaterShadowRejected("The MQTT broker declined the shadow subscription")
                    self._subscribed.add(topic)
                    return

    async def _await_response(self, topic: str, token: str) -> dict[str, Any]:
        accepted = f"{topic}/accepted".encode()
        rejected = f"{topic}/rejected".encode()
        while True:
            header, packet = await self._receive()
            # The subscription requests QoS 0, so no packet identifier follows
            # the topic. Skip retained messages and non-PUBLISH packets.
            if header & 0xF7 != 0x30 or len(packet) < 2:
                continue
            topic_end = 2 + int.from_bytes(packet[:2], "big")
            response_topic = packet[2:topic_end]
            if response_topic not in (accepted, rejected):
                continue
            try:
                response = json.loads(packet[topic_end:])
            except (ValueError, RecursionError):
                continue
            if not isinstance(response, dict) or response.get("clientToken") != token:
                continue
            if response_topic == rejected:
                raise PhilipsWaterShadowRejected("The MQTT shadow service rejected the request")
            return response

    async def _request(self, operation: str, desired: dict[str, Any] | None = None) -> dict[str, Any]:
        topic = f"{self._topic_prefix}/{operation}"
        token = token_hex(16)
        request: dict[str, Any] = {"clientToken": token}
        if desired is not None:
            request["state"] = {"desired": desired}
        body = _mqtt_text(topic) + json.dumps(request, separators=(",", ":")).encode()
        async with self._request_lock:
            try:
                await self._subscribe(topic)
            except _TRANSPORT_ERRORS:
                raise PhilipsWaterShadowError("Could not subscribe to the MQTT shadow") from None
            try:
                async with timeout(_RESPONSE_TIMEOUT):
                    await self._send(0x30, body)
                    return await self._await_response(topic, token)
            except PhilipsWaterShadowRejected:
                raise
            except (PhilipsWaterShadowError, *_TRANSPORT_ERRORS):
                if desired is not None:
                    raise PhilipsWaterShadowUnconfirmed("The MQTT broker did not confirm the preset request") from None
                raise PhilipsWaterShadowError("Could not read the MQTT shadow") from None

    async def async_read(self) -> ShadowState:
        """Read the latest reported state and its field timestamps."""
        response = await self._request("get")
        reported = _mapping(response.get("state"), "reported")
        metadata = _mapping(response.get("metadata"), "reported")
        timestamps = {}
        for field, info in metadata.items():
            if isinstance(info, dict) and (stamp := _nonnegative_int(info.get("timestamp"))) is not None:
                timestamps[field] = stamp
        # The cloud can accept a preset long before the appliance reports it.
        # Ignore an old desired value left over after a local panel change.
        desired = _mapping(response.get("state"), "desired")
        delta = _mapping(response.get("state"), "delta")
        targets = _mapping(response.get("metadata"), "desired")
        pending = {}
        for field in _PRESETS:
            code = _nonnegative_int(desired.get(field))
            stamp = _nonnegative_int(_mapping(targets, field).get("timestamp"))
            if (code is not None and _nonnegative_int(delta.get(field)) == code
                    and stamp is not None and field in timestamps and stamp >= timestamps[field]
                    and field in reported and str(reported[field]) != str(code)):
                pending[field] = code
        return ShadowState(
            reported=reported,
            timestamps=timestamps,
            version=_nonnegative_int(response.get("version")),
            timestamp=_nonnegative_int(response.get("timestamp")),
            pending_presets=pending,
        )

    async def async_publish_preset(self, mapping: dict[str, int]) -> None:
        """Set one or both preset codes and wait for cloud acceptance."""
        if not mapping or not mapping.keys() <= _PRESETS or any(
            type(code) is not int or not 0 <= code < 2**31 for code in mapping.values()
        ):
            raise PhilipsWaterShadowError("Invalid Philips Water Health preset")
        await self._request(
            "update",
            {**mapping, "CommandType": "app", "EnduserId": self._device_id},
        )
