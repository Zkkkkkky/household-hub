import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { send } from './http.mjs'

const types = {
    '.html': 'text/html; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
}

// Only names registered here can reach the filesystem. Local-only controls
// stay off the public gateway even if a new file appears in web/public.
const shared = [
    'index.html', 'manifest.webmanifest', 'sw.js', 'offline.html', 'offline.css', 'icon-192.png', 'icon-512.png',
    'app.js', 'styles.css', 'account.js', 'phone.js', 'remote.js', 'remote.css', 'device-view.js', 'capabilities.js',
    'memory.js', 'memory.css', 'persona.js', 'persona.css', 'proactive.js', 'proactive.css',
    'omni.js', 'omni-picker.js', 'omni-audio.js', 'omni-capture.js', 'voice.js', 'voice-capture.js',
    'chat-speech.js', 'vision.js', 'camera-ptz.js', 'robot-video.js',
]
const local = [
    'trusted.js', 'trusted.css', 'system.js', 'catalog.js', 'catalog.css', 'camera-settings.js',
    'child-activity.js', 'model-picker.js', 'ps5-center.js', 'transfers.js',
]
const player = '/vendor/hls.js'
const files = new Map()
for (const name of [...shared, ...local]) {
    const path = name === 'index.html' ? '/' : '/' + name
    files.set(path, { url: new URL('../public/' + name, import.meta.url), type: types[extname(name)], remote: shared.includes(name) })
}

export function isRemoteAsset(path) {
    return path === player || files.get(path)?.remote === true
}

// Return false for other routes so normal authentication and API handling
// continue. The caller has already checked Host, Origin and the remote policy.
export async function serveAsset(response, method, path, transfersAvailable) {
    if (method !== 'GET' && method !== 'HEAD') return false
    if (path === '/transfers.js' && !transfersAvailable) return false
    const file = files.get(path)
    if (!file && path !== player) return false
    let content
    try {
        content = await readFile(file ? file.url : new URL(import.meta.resolve('hls.js/dist/hls.light.min.mjs')))
    } catch (error) {
        if (path !== player || !['ERR_MODULE_NOT_FOUND', 'ENOENT'].includes(error.code)) throw error
        send(response, 503, { error: '请先安装家庭管家的播放器依赖。' })
        return true
    }
    response.writeHead(200, { 'Content-Type': file?.type ?? types['.js'] })
    response.end(method === 'HEAD' ? undefined : content)
    return true
}
