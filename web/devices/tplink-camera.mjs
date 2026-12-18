import { Readable } from 'node:stream'
import { isCurrent, requireSession } from '../auth/sessions.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { send } from '../network/http.mjs'
import { jpegFrames } from '../public/robot-video.js'
import { createTplinkProvider } from './providers/tplink.mjs'
import { captureTplinkFrames } from './tplink-frames.mjs'

const preview = /^\/api\/direct\/tplink\/([12])\/live\.mjpeg$/
const deny = response => send(response, 403, { error: '请通过已登录的本机或家庭 HTTPS 看板查看双摄。' })

// The dashboard login covers local playback. The configuration version
// binds each stream and observation to the camera that it started with.
export function createTplinkCamera({ provider = createTplinkProvider(), timeout = 15_000 } = {}) {
    const cancelled = new WeakSet()
    const feeds = new Map()
    let closed = false

    function allowed(session) {
        return !closed && session?.site && !session.site.remote && (session.site.secure || session.site.setup) &&
            !cancelled.has(session) && isCurrent(session)
    }

    function authorization(session) {
        return allowed(session) ? provider.version() : null
    }

    function describe(session) {
        return authorization(session) ? { tplinkCamera: true } : {}
    }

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
                    if (!allowed(session)) {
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

    function subscribe(session, channel, version, receive, end) {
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
        const viewer = { session, receive, finish() {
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
            else send(response, 503, { error: '双摄暂时无法出图，请检查设备连接。' })
        })
        if (!response.writableEnded && !response.destroyed) response.once('close', finish)
    }

    async function capture(session, signal) {
        const version = authorization(session)
        function check() {
            signal.throwIfAborted()
            requireSession(session)
            if (!version || version !== authorization(session)) {
                throw new HomeAssistantError('双摄配置或访问权限已变化，请刷新看板。', 403)
            }
        }
        check()
        return captureTplinkFrames((channel, receive, end) => subscribe(session, channel, version, receive, end), signal, check)
    }

    async function route(request, response, session, url) {
        requireSession(session)
        const site = request.headers['sec-fetch-site']
        const match = preview.exec(url.pathname)
        if (!allowed(session) || !match || request.method !== 'GET' || url.search ||
            (site && site !== 'same-origin') || !session.sessionStamp ||
            request.headers['x-dashboard-session'] !== session.sessionStamp) return deny(response)
        const version = provider.version()
        if (!version) return send(response, 404, { error: '双摄尚未配置。' })
        if (!response.destroyed) play(response, session, Number(match[1]), version)
    }

    function cancel(session) {
        cancelled.add(session)
        for (const feed of feeds.values()) {
            for (const viewer of feed.viewers) if (viewer.session === session) viewer.finish()
        }
    }

    return { describe, authorization, capture, route, cancel, close() {
        closed = true
        for (const feed of feeds.values()) stop(feed)
    } }
}
