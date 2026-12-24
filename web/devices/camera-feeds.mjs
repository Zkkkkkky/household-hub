import { Readable } from 'node:stream'
import { send } from '../network/http.mjs'
import { jpegFrames } from '../public/robot-video.js'

// Each provider owns its decoder and configuration version. A preview and an
// on-demand observation can share a worker, but never a cached frame.
export function createCameraFeeds(provider, allowed, timeout, unavailable) {
    const feeds = new Map()

    function stop(feed) {
        if (feeds.get(feed.channel) !== feed) return
        feeds.delete(feed.channel)
        clearTimeout(feed.timer)
        feed.child?.kill()
        for (const viewer of feed.viewers) viewer.finish()
    }

    function watch(feed) {
        clearTimeout(feed.timer)
        feed.timer = setTimeout(() => stop(feed), timeout)
    }

    // One decoder per lens. Join only at complete JPEG boundaries. A slow
    // viewer skips frames instead of blocking the other viewers or buffering.
    async function pump(feed) {
        try {
            const child = await provider.stream(feed.channel, feed.version)
            child.on('error', () => stop(feed))
            if (feeds.get(feed.channel) !== feed) return child.kill()
            feed.child = child
            for await (const frame of jpegFrames(Readable.toWeb(child.stdout))) {
                const pixels = Buffer.from(await frame.arrayBuffer())
                if (provider.version() !== feed.version || !feed.viewers.size) break
                watch(feed)
                const header = '--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + pixels.length + '\r\n\r\n'
                for (const viewer of feed.viewers) {
                    const { session } = viewer
                    if (viewer.stamp !== session.sessionStamp || !allowed(session, feed.version, viewer.capability)) {
                        viewer.finish()
                        continue
                    }
                    viewer.receive(pixels, header)
                }
            }
        } catch {
            // Never forward decoder output, credentials or network details.
        } finally {
            stop(feed)
        }
    }

    function subscribe(session, channel, version, receive, end, capability = 'vision') {
        let feed = feeds.get(channel)
        if (feed && feed.version !== version) {
            stop(feed)
            feed = null
        }
        const fresh = !feed
        if (fresh) {
            feed = { channel, version, viewers: new Set() }
            feeds.set(channel, feed)
        }
        const viewer = { session, stamp: session.sessionStamp, capability, receive, finish() {
            if (!feed.viewers.delete(viewer)) return
            clearTimeout(viewer.timer)
            end(viewer.finish)
            if (!feed.viewers.size) stop(feed)
        } }
        feed.viewers.add(viewer)
        viewer.timer = setTimeout(viewer.finish, Math.max(0, session.mustEndAt - Date.now()))
        if (fresh) {
            watch(feed)
            void pump(feed)
        }
        return viewer.finish
    }

    function play(response, session, channel, version) {
        function receive(pixels, header) {
            if (response.destroyed || response.writableNeedDrain) return
            if (!response.headersSent) response.writeHead(200, {
                'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
                'Cache-Control': 'no-store',
                'Cross-Origin-Resource-Policy': 'same-origin',
            })
            response.write(header)
            response.write(pixels)
            response.write('\r\n')
        }
        const finish = subscribe(session, channel, version, receive, release => {
            response.off('close', release)
            if (response.destroyed) return
            if (response.headersSent) response.end()
            else send(response, 503, { error: unavailable })
        }, 'preview')
        if (!response.writableEnded && !response.destroyed) response.once('close', finish)
    }

    function cancel(session) {
        for (const feed of feeds.values()) {
            for (const viewer of feed.viewers) if (viewer.session === session) viewer.finish()
        }
    }

    return { subscribe, play, cancel, close() {
        for (const feed of feeds.values()) stop(feed)
    } }
}
