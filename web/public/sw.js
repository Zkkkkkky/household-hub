// The shell is deliberately limited to public, non-executable assets.
// Bump the version when changing the offline page or its icons.
const prefix = 'household-static-'
const version = prefix + 'v1'
const offline = '/offline.html'
const shell = new Map([
    [offline, 'text/html'],
    ['/offline.css', 'text/css'],
    ['/icon-192.png', 'image/png'],
    ['/icon-512.png', 'image/png'],
    ['/manifest.webmanifest', 'application/manifest+json'],
])
const styles = new Set(['/styles.css', '/memory.css', '/persona.css', '/proactive.css', '/remote.css', '/trusted.css'])

async function download(path, type) {
    // Never copy a page's credentials, request headers or query parameters
    // into a cache fetch. A captive portal or redirect must not replace CSS.
    const response = await fetch(path, {
        credentials: 'omit', mode: 'same-origin', redirect: 'error', cache: 'no-store',
    })
    if (response.type === 'basic' && response.status === 200 && !response.redirected &&
        response.headers.get('content-type')?.split(';')[0].trim() === type &&
        !/cookie|authorization|\*/i.test(response.headers.get('vary') || '')) {
        try {
            const cache = await caches.open(version)
            await cache.put(path, response.clone())
        } catch {
            // Private browsing or exhausted storage: keep the online page working.
        }
    }
    return response
}

self.addEventListener('install', event => {
    event.waitUntil(Promise.all([...shell].map(([path, type]) => download(path, type))))
})

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const keys = await caches.keys()
        await Promise.all(keys.filter(key => key.startsWith(prefix) && key !== version).map(key => caches.delete(key)))
        await self.clients.claim()
    })())
})

async function cached(path) {
    try { return await (await caches.open(version)).match(path) }
    catch { return undefined }
}

async function staticResponse(path) {
    if (shell.has(path)) return (await cached(path)) || download(path, shell.get(path))
    try { return await download(path, 'text/css') }
    catch { return (await cached(path)) || Response.error() }
}

self.addEventListener('fetch', event => {
    const request = event.request
    if (request.method !== 'GET' || request.headers.has('range') || request.headers.has('authorization')) return
    const url = new URL(request.url)
    if (url.origin !== self.location.origin || url.search) return
    if (request.mode === 'navigate' && url.pathname === '/') {
        // Always fetch the real login page online, never store it. Offline
        // fallback carries neither account details nor a last-known snapshot.
        event.respondWith(fetch(request).catch(async () => (await cached(offline)) ||
            new Response('暂时无法连接家庭管家，请在网络恢复后重试。', {
                status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            })))
    } else if (shell.has(url.pathname) || styles.has(url.pathname)) {
        event.respondWith(staticResponse(url.pathname))
    }
})
