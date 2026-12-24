import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { createRemotePolicy } from '../remote-policy.mjs'
import { isRemoteAsset, serveAsset } from './assets.mjs'

function response() {
    return {
        writeHead(status, headers) { this.status = status; this.type = headers['Content-Type'] },
        end(body) { this.body = body },
    }
}

test('the dashboard serves only registered files and the public subset matches Caddy', async () => {
    const root = new URL('../public/', import.meta.url)
    const caddy = await readFile(new URL('../../gateway/Caddyfile', import.meta.url), 'utf8')
    const list = caddy.match(/@asset\s*\{\s*method GET HEAD\s+path ([^\r\n]+)/)[1].trim().split(/\s+/)
    const publicPaths = new Set(list.filter(path => !['/.well-known/assetlinks.json', '/api/voice/preview'].includes(path)))
    const policy = createRemotePolicy({})
    for (const name of [...await readdir(root), 'vendor/hls.js']) {
        const path = name === 'index.html' ? '/' : '/' + name
        const shared = publicPaths.delete(path)
        assert.equal(isRemoteAsset(path), shared, path)
        for (const method of ['GET', 'HEAD']) {
            assert.equal(policy.allows(method, path), shared, method + ' ' + path)
            const result = response()
            assert.equal(await serveAsset(result, method, path, true), true, path)
            assert.equal(result.status, 200)
            assert.ok(result.type)
            if (method === 'HEAD') assert.equal(result.body, undefined)
            else if (name !== 'vendor/hls.js') assert.deepEqual(result.body, await readFile(new URL(name, root)))
        }
        assert.equal(await serveAsset(response(), 'POST', path, true), false)
    }
    assert.deepEqual([...publicPaths], [])
    assert.equal(await serveAsset(response(), 'GET', '/transfers.js', false), false)
    for (const path of ['/index.html', '/server.mjs', '/../server.mjs', '/auth/', '/unregistered.js']) {
        assert.equal(isRemoteAsset(path), false)
        assert.equal(await serveAsset(response(), 'GET', path, true), false)
    }
})
