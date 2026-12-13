"""Offline tests for Kinesis control messages and first-frame cancellation."""

import asyncio
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch


adapter = Path(__file__).resolve().parents[1] / "ecovacs-live"
with patch.object(sys, "path", [str(adapter), *sys.path]):
    from signaling import handle_control, ready_for_offer, wait_for_frame


def session():
    return SimpleNamespace(
        status="connecting", error=None,
        first_frame_event=asyncio.Event(), stop_event=asyncio.Event(),
    )


class SignalingTests(IsolatedAsyncioTestCase):
    async def test_offer_wait_can_be_interrupted_and_never_restarts(self):
        live = session()
        now = asyncio.get_running_loop().time()
        self.assertTrue(await ready_for_offer(live, now - 1))
        self.assertTrue(await ready_for_offer(live, now + 0.01))
        self.assertGreaterEqual(asyncio.get_running_loop().time(), now + 0.009)
        waiting = asyncio.create_task(ready_for_offer(live, now + 10))
        await asyncio.sleep(0)
        live.stop_event.set()
        self.assertFalse(await asyncio.wait_for(waiting, 1))
        self.assertFalse(await ready_for_offer(live, now))

    async def test_no_answer_ends_early_but_decoding_keeps_its_full_budget(self):
        live = session()
        live.pc = SimpleNamespace(signalingState="have-local-offer")
        with self.assertRaises(asyncio.TimeoutError):
            await wait_for_frame(live, 1, answer_timeout=0.001)
        self.assertFalse(live.first_frame_event.is_set())
        self.assertFalse(live.stop_event.is_set())
        live.pc.signalingState = "stable"
        asyncio.get_running_loop().call_later(0.02, live.first_frame_event.set)
        self.assertTrue(await wait_for_frame(live, 1, answer_timeout=0.001))

    async def test_status_without_payload_exposes_only_an_error_code(self):
        for code in ["400", 403, "500", 599]:
            live = session()
            self.assertTrue(await handle_control(live, {
                "messageType": "STATUS_RESPONSE",
                "statusResponse": {
                    "statusCode": code, "description": "private detail",
                    "errorType": "private detail", "correlationId": "private id",
                },
            }))
            self.assertEqual(live.error, f"kvs_status={code}")
            self.assertEqual(live.status, "error")
            self.assertTrue(live.stop_event.is_set())

    async def test_untrusted_status_data_never_reaches_error(self):
        for response in [None, "400", [], {}, *(
            {"statusCode": code} for code in [
                "400\n", "４００", "400 private", "999", 400.0, True, [], {},
            ]
        )]:
            live = session()
            self.assertTrue(await handle_control(live, {
                "messageType": "STATUS_RESPONSE", "statusResponse": response,
            }))
            self.assertEqual(live.error, "kvs_status=unknown")
            self.assertTrue(live.stop_event.is_set())

    async def test_success_and_media_messages_do_not_stop_session(self):
        live = session()
        for status in [{"statusCode": 200}, {"statusCode": "299"}, {"success": True}]:
            self.assertTrue(await handle_control(live, {
                "messageType": "STATUS_RESPONSE", "statusResponse": status,
            }))
        for kind in ["ICE_CANDIDATE", "SDP_ANSWER", "OTHER"]:
            self.assertFalse(await handle_control(live, {"messageType": kind}))
        self.assertEqual(live.status, "connecting")
        self.assertIsNone(live.error)
        self.assertFalse(live.stop_event.is_set())

    async def test_control_ends_pending_wait_without_a_frame(self):
        for kind, error in [
            ("GO_AWAY", "kvs_go_away"), ("RECONNECT_ICE_SERVER", "kvs_reconnect"),
        ]:
            live = session()
            waiting = asyncio.create_task(wait_for_frame(live, 1))
            await asyncio.sleep(0)
            self.assertTrue(await handle_control(live, {"messageType": kind}))
            self.assertFalse(await waiting)
            self.assertEqual(live.error, error)
            self.assertEqual(live.status, "error")
            self.assertFalse(live.first_frame_event.is_set())

    async def test_first_frame_and_shutdown_priority(self):
        live = session()
        live.first_frame_event.set()
        self.assertTrue(await wait_for_frame(live, 1))
        live.stop_event.set()
        self.assertFalse(await wait_for_frame(live, 1))

    async def test_timeout_and_cancellation_drain_both_waiters(self):
        before = asyncio.all_tasks()
        with self.assertRaises(asyncio.TimeoutError):
            await wait_for_frame(session(), 0)
        self.assertFalse(asyncio.all_tasks() - before)
        waiting = asyncio.create_task(wait_for_frame(session(), 60))
        await asyncio.sleep(0)
        waiting.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await waiting
        self.assertFalse(asyncio.all_tasks() - before)
