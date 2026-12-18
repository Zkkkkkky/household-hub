"""Offline decoder lifecycle tests. No HA instance, RTSP or device access."""

import ast
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from time import monotonic_ns
from types import SimpleNamespace
import unittest

component = Path(__file__).resolve().parents[1] / "custom_components" / "household_camera"
spec = spec_from_file_location("camera_feeds", component / "feeds.py")
feeds = module_from_spec(spec)
spec.loader.exec_module(feeds)


class Clock:
    now = 0

    def time(self):
        return self.now

    def call_later(self, delay, fn):
        timer = SimpleNamespace(due=self.now + delay, fire=fn, cancelled=False)
        timer.cancel = lambda: setattr(timer, "cancelled", True)
        return timer


class CameraFeeds(unittest.TestCase):
    def setUp(self):
        self.starts = []
        self.clock = Clock()
        self.pool = feeds.DecoderPool(self.clock, lambda entity, feed: self.starts.append(feed))
        self.addCleanup(self.pool.shutdown)

    def subscribe(self, key="a", seconds=0):
        return self.pool.subscribe(key, key, seconds)

    def smart(self, key="a"):
        self.pool.configure(key, key, "smart")
        feed, queue = self.subscribe(key, 60)
        feed.offer(b"live", monotonic_ns() + 1)
        self.pool.unsubscribe(key, feed, queue)
        return feed

    def test_module_syntax(self):
        for path in component.glob("*.py"):
            ast.parse(path.read_text(), str(path))

    def test_no_hold_by_default_even_with_idle_header(self):
        first, q1 = self.subscribe(seconds=60)
        second, q2 = self.subscribe(seconds=60)
        self.assertIs(first, second)
        self.assertEqual(len(self.starts), 1)
        self.pool.unsubscribe("a", first, q1)
        self.assertFalse(first.stopped.is_set())
        self.pool.unsubscribe("a", second, q2)
        self.assertTrue(first.stopped.is_set())
        self.assertFalse(self.pool.feeds)

    def test_smart_reuses_only_healthy_stream_and_drops_prejoin_frames(self):
        first = self.smart()
        old = first.timer
        self.assertEqual(old.due, 60)
        self.clock.now = 59
        second, queue = self.subscribe(seconds=60)
        self.assertIs(first, second)
        self.assertTrue(old.cancelled)
        old.fire()
        self.assertFalse(first.stopped.is_set())
        first.offer(b"old", second.viewers[queue][0])
        self.assertTrue(queue.empty())
        first.offer(b"new", second.viewers[queue][0] + 1)
        first.offer(b"newer", second.viewers[queue][0] + 2)
        self.assertEqual(queue.get_nowait(), b"newer")
        self.pool.unsubscribe("a", second, queue)
        self.assertEqual(second.timer.due, 119)
        old.fire()
        self.assertFalse(first.stopped.is_set())
        second.timer.fire()
        self.assertTrue(first.stopped.is_set())
        self.assertFalse(self.pool.feeds)

    def test_expired_callback_cannot_close_a_replacement_source(self):
        first = self.smart()
        old = first.timer
        replacement, queue = self.pool.subscribe("a", "different", 60)
        self.assertIsNot(first, replacement)
        self.assertTrue(first.stopped.is_set())
        old.fire()
        self.assertFalse(replacement.stopped.is_set())
        self.pool.unsubscribe("a", replacement, queue)
        self.assertFalse(self.pool.feeds)

    def test_remote_and_analysis_viewers_never_extend_retention(self):
        first = self.smart()
        self.clock.now = 12
        second, queue = self.subscribe()
        self.assertIs(first, second)
        self.pool.unsubscribe("a", second, queue)
        self.assertEqual(second.timer.due, 60)
        second.timer.fire()
        fresh, q2 = self.subscribe()
        fresh.offer(b"new", monotonic_ns())
        self.pool.unsubscribe("a", fresh, q2)
        self.assertFalse(self.pool.feeds)

    def test_resident_explicit_selection_budget_and_unpin(self):
        self.assertFalse(self.starts)
        temporary = self.smart()
        self.pool.configure("b", "b", "resident")
        self.pool.configure("c", "c", "resident")
        self.assertTrue(temporary.stopped.is_set())
        self.assertEqual(set(self.pool.feeds), {"b", "c"})
        with self.assertRaises(ValueError):
            self.pool.configure("d", "d", "resident")
        self.assertTrue(self.smart("d").stopped.is_set())
        feed, q = self.subscribe("b")
        self.pool.unsubscribe("b", feed, q)
        self.assertFalse(feed.stopped.is_set())
        self.pool.configure("b", "b", "eco")
        self.assertTrue(feed.stopped.is_set())
        self.assertEqual(set(self.pool.feeds), {"c"})

    def test_three_failures_fall_back_to_on_demand_and_shutdown_cancels_retries(self):
        self.pool.configure("a", "a", "resident")
        for delay in (5, 10):
            self.pool.failed("a", self.pool.feeds["a"])
            self.assertEqual(self.pool.retries["a"].due, delay)
            self.pool.retries["a"].fire()
        self.pool.failed("a", self.pool.feeds["a"])
        self.assertNotIn("a", self.pool.retries)
        self.assertEqual(self.pool.mode("a", "a"), "eco")
        fresh, queue = self.subscribe()
        self.pool.unsubscribe("a", fresh, queue)
        self.assertTrue(fresh.stopped.is_set())
        self.pool.configure("a", "a", "resident")
        self.pool.failed("a", self.pool.feeds["a"])
        retry = self.pool.retries["a"]
        self.pool.shutdown()
        self.assertTrue(retry.cancelled)
        retry.fire()
        self.assertFalse(self.pool.feeds)

    def test_hung_feed_or_source_change_never_keeps_a_viewer_on_stale_stream(self):
        first, q = self.subscribe()
        first.last_frame = monotonic_ns() - 9_000_000_000
        second, _ = self.subscribe()
        self.assertTrue(first.stopped.is_set())
        self.assertIsNone(q.get_nowait())
        self.assertIsNot(second, first)
        self.pool.failed("a", first)
        self.assertFalse(second.stopped.is_set())
        self.pool.shutdown()
        self.assertTrue(second.stopped.is_set())


if __name__ == "__main__":
    unittest.main()
