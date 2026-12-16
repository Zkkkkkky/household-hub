"""Offline traffic fixtures for the single-capability worker. No HA or network."""

from hashlib import sha256
from pathlib import Path
import os
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, MagicMock, patch


def load_worker():
    # Exercise the real metadata parser and shadow types, replacing only
    # optional third-party dependencies in the offline test process.
    with patch.dict(sys.modules, {"aiohttp": MagicMock(), "yarl": MagicMock()}), \
            patch.object(sys, "path", [str(Path(__file__).resolve().parent), *sys.path]):
        import authorize_philips
        import philips
        from shadow import ShadowState

        return philips, ShadowState, authorize_philips


worker, State, enrollment = load_worker()
key = sha256(b"test-id").hexdigest()
read = {"op": "read", "fingerprint": key}
write = {**read, "op": "write", "volumeMl": 300}


class PhilipsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.row = {
            "device": {"id": "test-id"}, "product": {"category": "WaterDispenser"},
            "deviceNickname": "private nickname", "online": True,
            "showAttributes": [
                {"id": "SetTemp", "valueMapping": {"2": "55℃"}},
                {"id": "SetOutlet", "valueMapping": {
                    "1": "200 mL", "2": "300 mL", "3": "0 mL",
                    "4": "450 mL", "5": "450 mL",
                }},
            ],
        }
        self.rows = [self.row]
        self.api = AsyncMock()
        self.api._request.return_value = [{"devices": self.rows}]
        self.api.async_get_shadow_connection.return_value = ("broker", "client")
        self.connect = MagicMock()
        self.shadow = self.connect.return_value.__aenter__.return_value
        self.before = State({"SetOutlet": "1"}, {}, 10, 100)
        self.after = State({"SetOutlet": 2}, {"SetOutlet": 101}, 11, 102)
        self.shadow.async_read = AsyncMock(return_value=self.before)
        self.shadow.async_publish_preset = AsyncMock()

    async def call(self, request):
        return await worker.execute(request, "credential", self.api, self.connect)

    async def test_discover_offline_and_read_without_time(self):
        self.rows.append({"device": {"id": "other"}, "product": {"category": "WaterPurifier"}})
        self.assertEqual(await self.call({"op": "discover"}), [{"fingerprint": key}])
        self.connect.assert_not_called()
        self.assertEqual(await self.call(read), {"volumeMl": 200, "options": [200, 300], "reportedAt": None})
        self.connect.assert_called_once_with("broker", "client", "test-id")
        self.shadow.async_publish_preset.assert_not_awaited()

    async def test_device_selection_is_unique_and_not_by_name(self):
        for request, reason in [({**write, "fingerprint": "a" * 64}, "missing"), (write, "ambiguous")]:
            if reason == "ambiguous":
                self.rows.append(self.row.copy())
            with self.assertRaisesRegex(worker.Refusal, reason):
                await self.call(request)
        self.connect.assert_not_called()

    async def test_reject_other_capabilities_and_invalid_values(self):
        for request in [
            {**write, "temperature": 55}, {**read, "volumeMl": 300}, {**write, "op": "pour"},
            {**write, "expectedOptions": [200, 300, 500]},
            *({**write, "volumeMl": value} for value in (True, "300", 0, 450, 700)),
        ]:
            with self.assertRaises(worker.Refusal):
                await self.call(request)
        self.row["online"] = False
        with self.assertRaisesRegex(worker.Refusal, "offline"):
            await self.call(write)
        self.connect.assert_not_called()

    async def test_write_once_then_independent_versioned_readback(self):
        self.shadow.async_read.side_effect = [self.before, self.before, self.after]
        with patch.object(worker.asyncio, "sleep", new=AsyncMock()):
            result = await self.call({**write, "expectedOptions": [200, 300]})
        self.assertEqual(result, {
            "volumeMl": 300, "options": [200, 300], "reportedAt": "1970-01-01T00:01:41+00:00",
        })
        self.shadow.async_publish_preset.assert_awaited_once_with({"SetOutlet": 2})
        self.assertEqual(self.shadow.async_read.await_count, 3)
        self.connect.return_value.__aexit__.assert_awaited_once()

    async def test_busy_missing_or_unknown_state_never_writes(self):
        for state in [
            State({"SetOutlet": 1, "Status": "4"}, {}, 10, 100),
            State({"SetOutlet": 2, "Status": 3}, {}, 10, 100),
            State({"SetOutlet": "4"}, {}, 10, 100),
            State({"SetOutlet": 1}, {}, None, 100),
            State({"SetOutlet": 1}, {}, 10, None),
        ]:
            self.shadow.async_read.return_value = state
            with self.assertRaises(worker.Refusal):
                await self.call(write)
        self.shadow.async_read.return_value = self.after
        self.assertEqual((await self.call(write))["volumeMl"], 300)
        self.shadow.async_publish_preset.assert_not_awaited()

    async def test_caps_and_reported_time_match_ha(self):
        self.row["showAttributes"][1]["valueMapping"].update({
            "6": "9999 mL", "7": "10000 mL", "8": "350 mL", "008": "425 mL",
        })
        self.shadow.async_read.return_value = State({"SetOutlet": "6"}, {"SetOutlet": 2**100}, 1, 1)
        self.assertEqual(await self.call(read), {"volumeMl": 9999, "options": [200, 300, 9999], "reportedAt": None})
        with self.assertRaisesRegex(worker.Refusal, "unsupported"):
            await self.call({**write, "volumeMl": 350})
        self.shadow.async_publish_preset.assert_not_awaited()

    async def test_stale_or_failed_readback_never_republishes(self):
        replies = [
            State({"SetOutlet": 2}, {"SetOutlet": 101}, 10, 102),
            State({"SetOutlet": 2}, {"SetOutlet": 99}, 11, 102),
            State({"SetOutlet": 2}, {}, 11, 102),
            TimeoutError("vendor detail"),
        ]
        for reply in replies:
            self.shadow.async_publish_preset.reset_mock()
            self.shadow.async_read.side_effect = [self.before, reply, reply, reply]
            with patch.object(worker.asyncio, "sleep", new=AsyncMock()), \
                    self.assertRaisesRegex(worker.Refusal, "^unconfirmed$"):
                await self.call(write)
            self.shadow.async_publish_preset.assert_awaited_once_with({"SetOutlet": 2})

    async def test_ambiguous_publish_failure_is_never_retried(self):
        self.shadow.async_publish_preset.side_effect = TimeoutError("sensitive detail")
        with self.assertRaisesRegex(worker.Refusal, "^unconfirmed$"):
            await self.call(write)
        self.shadow.async_publish_preset.assert_awaited_once_with({"SetOutlet": 2})

    @unittest.skipIf(os.name == "nt" and sys.version_info < (3, 13), "Windows private mkdir needs 3.13+")
    async def test_explicit_enrollment_never_overwrites_or_auto_sends_sms(self):
        self.api.async_verify_sms.return_value = "fixture-token"
        with TemporaryDirectory() as directory, \
                patch.object(enrollment, "getpass", side_effect=["10000000000", "10000000000", "123456"]), \
                patch("builtins.input", side_effect=["cancel", "YES"]):
            path = Path(directory) / "private"
            self.assertFalse(await enrollment.authorize(self.api, path))
            self.api.async_request_sms.assert_not_awaited()
            self.assertFalse(path.exists())
            self.assertTrue(await enrollment.authorize(self.api, path))
            with self.assertRaises(ValueError):
                await enrollment.authorize(self.api, path)
            self.api.async_request_sms.assert_awaited_once_with("+8610000000000")
            self.api.async_verify_sms.assert_awaited_once_with("+8610000000000", "123456")
            grant = path / "philips.token"
            self.assertEqual(grant.read_text("ascii"), "fixture-token")
            if os.name != "nt":
                self.assertEqual(grant.stat().st_mode & 0o077, 0)


if __name__ == "__main__":
    unittest.main()
