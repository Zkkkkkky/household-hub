"""One decoder per ONVIF entity. All pool mutations happen on the HA loop."""

import asyncio
import threading
from time import monotonic_ns


class Feed:
    def __init__(self, source):
        self.source = source
        self.stopped = threading.Event()
        self.viewers = {}
        self.timer = None
        self.warm_until = 0
        self.last_frame = None

    def offer(self, jpeg, produced_at):
        # The worker can have posted callbacks before the new viewer joined.
        # Neither those frames nor the last displayed frame are replayed.
        if self.stopped.is_set():
            return
        self.last_frame = produced_at
        for queue, (joined, _) in self.viewers.items():
            if produced_at <= joined:
                continue
            if queue.full():
                queue.get_nowait()
            queue.put_nowait(jpeg)

    def cancel_timer(self):
        if self.timer:
            self.timer.cancel()
            self.timer = None

    def stop(self):
        self.cancel_timer()
        self.stopped.set()
        for queue in self.viewers:
            if queue.full():
                queue.get_nowait()
            queue.put_nowait(None)


class DecoderPool:
    """No idle storage of image bytes. Idle decoders have a separate budget."""

    def __init__(self, loop, start, idle_limit=2):
        self.loop = loop
        self.start = start
        self.idle_limit = idle_limit
        self.feeds = {}
        self.modes = {}
        self.failures = {}
        self.retries = {}
        self.closed = False

    def release(self, entity_id, feed):
        if self.feeds.get(entity_id) is feed:
            del self.feeds[entity_id]
        feed.stop()

    def _cancel_retry(self, entity_id):
        timer = self.retries.pop(entity_id, None)
        if timer:
            timer.cancel()

    def _open(self, entity_id, source):
        self._cancel_retry(entity_id)
        feed = self.feeds.get(entity_id)
        if feed and (feed.source != source or feed.stopped.is_set() or
                     (feed.last_frame and monotonic_ns() - feed.last_frame > 8_000_000_000)):
            self.release(entity_id, feed)
            feed = None
        if not feed:
            feed = self.feeds[entity_id] = Feed(source)
            self.start(entity_id, feed)
        return feed

    def subscribe(self, entity_id, source, idle_seconds=0):
        if self.closed:
            raise RuntimeError("Camera service stopped")
        feed = self._open(entity_id, source)
        feed.cancel_timer()
        queue = asyncio.Queue(maxsize=1)
        hold = idle_seconds if self.modes.get(entity_id) == ("smart", source) else 0
        feed.viewers[queue] = (monotonic_ns(), hold)
        return feed, queue

    def unsubscribe(self, entity_id, feed, queue):
        viewer = feed.viewers.pop(queue, None)
        if not viewer or self.feeds.get(entity_id) is not feed:
            return
        now = self.loop.time()
        if viewer[1]:
            feed.warm_until = now + viewer[1]
        if feed.viewers:
            return
        mode = self.mode(entity_id, feed.source)
        if mode == "resident":
            return
        if (mode != "smart" or feed.warm_until <= now or
                not feed.last_frame or self.idle_count(exclude=entity_id) >= self.idle_limit):
            self.release(entity_id, feed)
            return

        def expire():
            if self.feeds.get(entity_id) is feed and feed.timer is timer and not feed.viewers:
                self.release(entity_id, feed)

        timer = feed.timer = self.loop.call_later(feed.warm_until - now, expire)

    def idle_count(self, exclude=None):
        # Always reserve capacity for resident policies even while being watched.
        reserved = {key for key, (mode, _) in self.modes.items()
                    if mode == "resident" and self.failures.get(key, 0) < 3}
        idle = {key for key, feed in self.feeds.items() if not feed.viewers}
        return len((reserved | idle) - {exclude})

    def mode(self, entity_id, source):
        mode, expected = self.modes.get(entity_id, ("eco", None))
        return mode if source == expected and self.failures.get(entity_id, 0) < 3 else "eco"

    def configure(self, entity_id, source, mode):
        if self.closed or mode not in ("resident", "smart", "eco"):
            raise ValueError("Invalid camera policy")
        if mode == "resident" and self.idle_count(exclude=entity_id) >= self.idle_limit:
            # A temporary warm decoder may yield to an explicitly pinned one.
            for key, other in list(self.feeds.items()):
                if key != entity_id and not other.viewers and other.timer:
                    self.release(key, other)
                    break
            else:
                raise ValueError("Camera resource limit")
        self._cancel_retry(entity_id)
        self.failures.pop(entity_id, None)
        self.modes.pop(entity_id, None)
        if mode != "eco":
            self.modes[entity_id] = mode, source
        feed = self.feeds.get(entity_id)
        if feed:
            feed.cancel_timer()
            feed.warm_until = 0
            if feed.source != source or (not feed.viewers and mode != "resident"):
                self.release(entity_id, feed)
        if mode == "resident":
            self._open(entity_id, source)

    def failed(self, entity_id, feed):
        if self.feeds.get(entity_id) is not feed:
            return
        self.release(entity_id, feed)
        source = feed.source
        if self.closed or self.mode(entity_id, source) != "resident":
            return
        count = self.failures.get(entity_id, 0) + 1
        self.failures[entity_id] = count
        if count >= 3:
            return

        def retry():
            if not self.closed and self.retries.get(entity_id) is timer:
                self._open(entity_id, source)

        timer = self.retries[entity_id] = self.loop.call_later(5 * count, retry)

    def shutdown(self):
        self.closed = True
        for entity_id in list(self.retries):
            self._cancel_retry(entity_id)
        for entity_id, feed in list(self.feeds.items()):
            self.release(entity_id, feed)
