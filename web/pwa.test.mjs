import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import sharp from 'sharp'

const origin = 'https://home.example.test'
const asset = path => new URL('./public' + path, import.meta.url)
const code = await readFile(asset('/sw.js'), 'utf8')

test('install metadata has a stable entry, opaque maskable icon and a static offline notice', async () => {
    const manifest = JSON.parse(await readFile(asset('/manifest.webmanifest'), 'utf8'))
    assert.equal(manifest.start_url, '/')
    assert.equal(manifest.scope, '/')
    assert.equal(manifest.display, 'standalone')
    assert.equal(manifest.lang, 'zh-CN')
    assert.ok(manifest.icons.some(icon => icon.purpose.includes('maskable')))
    for (const size of [192, 512]) {
        const icon = manifest.icons.find(item => item.sizes === size + 'x' + size)
        const picture = await sharp(await readFile(asset(icon.src))).metadata()
        assert.equal(picture.width, size)
        assert.equal(picture.height, size)
        assert.equal(picture.format, 'png')
        assert.equal(picture.hasAlpha, false)
    }
    const html = await readFile(asset('/offline.html'), 'utf8')
    assert.match(html, /href="\/">重新连接/)
    assert.doesNotMatch(html, /<script|\/api\/|<form|\/auth\/|localStorage/i)
})

function worker() {
    const handlers = new Map()
    const writes = new Map()
    const calls = []
    const removed = []
    const env = { handlers, writes, calls, removed }
    const caches = {
        async open() {
            return {
                put: async (path, value) => writes.set(path, value),
                match: async path => writes.get(path)?.clone(),
            }
        },
        keys: async () => ['household-static-old', 'unrelated'],
        delete: async key => removed.push(key),
    }
    async function fetch(request, options) {
        calls.push({ request, options })
        if (env.disconnected) throw new Error('offline')
        if (typeof request !== 'string') return new Response('online document')
        const type = request.endsWith('.css') ? 'text/css' : request.endsWith('.png') ? 'image/png'
            : request === '/offline.html' ? 'text/html' : 'application/manifest+json'
        const response = new Response(await readFile(asset(request)), {
            status: env.status ?? 200,
            headers: { 'content-type': env.mime ?? type, vary: env.vary ?? '' },
        })
        Object.defineProperty(response, 'type', { value: 'basic' })
        return response
    }
    const self = {
        location: { origin }, clients: { claim() {} },
        addEventListener: (name, handler) => handlers.set(name, handler),
    }
    runInNewContext(code, { self, fetch, caches, URL, Response })
    env.trigger = name => {
        let lifetime
        handlers.get(name)({ waitUntil(value) { lifetime = value } })
        return lifetime
    }
    env.request = (path, config = {}) => {
        let result
        handlers.get('fetch')({
            request: { method: 'GET', headers: new Headers(), url: new URL(path, origin).href, ...config },
            respondWith(value) { result = value },
        })
        return result
    }
    return env
}

test('only public, anonymous assets are cached, API, account, media and query requests bypass worker', async () => {
    const app = worker()
    await app.trigger('install')
    await app.trigger('activate')
    assert.deepEqual(app.removed, ['household-static-old'])
    assert.deepEqual([...app.writes.keys()].sort(), [
        '/icon-192.png', '/icon-512.png', '/manifest.webmanifest', '/offline.css', '/offline.html',
    ])
    assert.ok(app.calls.every(call => call.options.credentials === 'omit' && call.options.redirect === 'error'))
    const count = app.calls.length
    for (const path of [
        '/api/session', '/api/devices', '/api/memories', '/api/events', '/api/voice/preview',
        '/api/cameras/camera.test/stream/live.mjpeg', '/auth/login', '/auth/callback?state=id',
        '/?auth=failed', '/sw.js', '/app.js', '/styles.css?query=user', 'https://elsewhere.test/styles.css',
    ]) {
        assert.equal(app.request(path, { mode: 'navigate' }), undefined, path)
    }
    assert.equal(app.request('/styles.css', { method: 'POST' }), undefined)
    assert.equal(app.request('/styles.css', { headers: new Headers({ authorization: 'sample' }) }), undefined)
    assert.equal(app.request('/icon-192.png', { headers: new Headers({ range: 'bytes=0-9' }) }), undefined)
    assert.equal(app.calls.length, count)
    const page = await app.request('/', { mode: 'navigate' })
    assert.equal(await page.text(), 'online document')
    assert.equal(app.writes.has('/'), false)
    app.disconnected = true
    assert.match(await (await app.request('/', { mode: 'navigate' })).text(), /暂时连不上家中的管家/)
    assert.equal((await app.request('/icon-192.png')).status, 200)
})

test('network errors permit cached styles, invalid responses and redirects never poison the static cache', async () => {
    const app = worker()
    app.status = 403
    await app.request('/styles.css')
    app.status = 200
    app.mime = 'text/html'
    await app.request('/styles.css')
    app.mime = 'text/css'
    app.vary = 'Cookie'
    await app.request('/styles.css')
    assert.equal(app.writes.size, 0)
    app.vary = ''
    const original = await (await app.request('/styles.css')).text()
    assert.equal(app.writes.size, 1)
    app.disconnected = true
    assert.equal(await (await app.request('/styles.css')).text(), original)
    assert.equal((await app.request('/', { mode: 'navigate' })).status, 503)
})
