import { once } from 'node:events'
import { requireSession } from '../auth/sessions.mjs'
import { send } from '../network/http.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { createCameraPtz } from './camera-ptz.mjs'
import { createSingleCamera } from './single-camera.mjs'

export function createKudoudingCamera(options) {
    const { provider, timeout = 15_000 } = options
    const preview = createSingleCamera(options, 'kudouding', '酷豆丁')
    const control = session => preview.authorization(session, 'control')
    const motion = options.ptz !== false && provider.ptz ? createCameraPtz(provider, control, 'continuous') : null
    const originals = new Set()
    const denied = '请检查酷豆丁云台开关、登录及家庭看板权限。'

    async function controlPtz(session, action, request) {
        requireSession(session)
        if (!motion || !control(session)) throw new HomeAssistantError(denied, 403)
        return motion.execute(session, action, request)
    }

    // A browser video element cannot supply the custom session header. Require
    // a same-origin media request and pin the login and pairing for its lifetime.
    async function route(request, response, session, url) {
        if (url.pathname === '/api/direct/kudouding/ptz') {
            requireSession(session)
            const headers = request.headers
            const site = headers['sec-fetch-site']
            if (!motion || !control(session) || url.search ||
                headers['x-dashboard-session'] !== session.sessionStamp ||
                (site && site !== 'same-origin') ||
                (headers.origin ? headers.origin !== session.site.origin : site !== 'same-origin')) {
                return send(response, 403, { error: denied })
            }
            return motion.route(request, response, session)
        }
        if (url.pathname !== '/api/direct/kudouding/original.mp4') {
            return preview.route(request, response, session, url)
        }
        requireSession(session)
        const headers = request.headers
        const origin = headers.origin
        const site = headers['sec-fetch-site']
        const dest = headers['sec-fetch-dest']
        const stamp = session.sessionStamp
        const version = preview.authorization(session)
        if (!version || request.method !== 'GET' || url.search ||
            (origin && origin !== session.site.origin) || (site && site !== 'same-origin') ||
            (dest && dest !== 'video') || (!origin && !(site === 'same-origin' && dest === 'video')) ||
            (headers['x-dashboard-session'] && headers['x-dashboard-session'] !== stamp)) {
            return send(response, 403, { error: '请从已授权的家庭看板打开酷豆丁原画。' })
        }
        if (response.destroyed) return
        if (originals.size >= 2) return send(response, 429, { error: '原画连接已满，请切换到流畅。' })
        const controller = new AbortController()
        const job = { session, stop }
        let child, timer
        const valid = () => stamp === session.sessionStamp && preview.authorization(session) === version
        const guard = setInterval(() => { if (!valid()) stop() }, 1000)
        function stop() {
            if (!originals.delete(job)) return
            clearTimeout(timer)
            clearInterval(guard)
            response.off('close', stop)
            controller.abort()
            child?.kill()
            if (response.destroyed) return
            if (response.headersSent) response.end()
            else send(response, 503, { error: '暂时无法读取酷豆丁原画，请重试或切换到流畅。' })
        }
        originals.add(job)
        response.once('close', stop)
        timer = setTimeout(stop, timeout)
        try {
            child = await provider.stream(1, version, 'original')
            child.once('error', stop)
            if (controller.signal.aborted) return child.kill()
            for await (const chunk of child.stdout) {
                if (controller.signal.aborted || !valid() || response.destroyed) break
                timer.refresh()
                if (!response.headersSent) response.writeHead(200, {
                    'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none',
                    'Cross-Origin-Resource-Policy': 'same-origin',
                })
                if (!response.write(chunk)) await once(response, 'drain', { signal: controller.signal })
            }
        } catch {
            // Worker and stream errors may contain private device information.
        } finally {
            stop()
        }
    }
    return {
        ...preview, route, ptz: motion ? controlPtz : undefined, ptzGeneration: motion?.generation,
        cancel(session) {
            motion?.cancel(session)
            preview.cancel(session)
            for (const job of originals) if (job.session === session) job.stop()
        },
        close() {
            motion?.cancel()
            preview.close()
            for (const job of originals) job.stop()
        },
    }
}
