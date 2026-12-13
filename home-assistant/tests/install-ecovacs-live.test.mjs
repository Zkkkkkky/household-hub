import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { adaptKinesis, installEcovacsLive } from '../install-ecovacs-live.mjs'

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'household-video-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const names = [
        'LICENSE', '__init__.py', 'button.py', 'camera.py', 'client.py', 'config_flow.py', 'const.py',
        'entity.py', 'live_view.py', 'manifest.json', 'pin.py', 'sensor.py', 'strings.json', 'translations/en.json',
    ]
    const data = (name) => ({
        'manifest.json': '{"requirements":["aiortc==1.15.0","other"]}',
        'const.py': 'DEFAULT_COUNTRY = "AU"',
        'live_view.py': '    session_token: str\n' + 'kinesisvideo.{info.region}.amazonaws.com\n'.repeat(3) +
            '        self.video_frames = 0\n        elif kind == "ICE_CANDIDATE":\n        elif kind == "GO_AWAY":',
        'config_flow.py': 'from homeassistant import config_entries\nvol.Required(CONF_LIVE_VIEW_PIN): str, vol.Required(CONF_PASSWORD): str',
    })[name] ?? name
    const hash = createHash('sha256')
    for (const name of names) hash.update(name).update('\0').update(data(name)).update('\0')
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(options.redirect, 'error')
        const path = new URL(url)
        assert.equal(path.origin, 'https://raw.githubusercontent.com')
        const name = path.pathname.split('/d25e318102c13ed027c15e4842d0c0ebc795dcbc/')[1]
            .replace(/^custom_components\/ecovacs_live\//, '')
        assert.ok(names.includes(name))
        return new Response(data(name))
    })
    const target = join(root, 'runtime', 'config', 'custom_components', 'ecovacs_live')
    return { root, target, fetch, digest: hash.digest('hex') }
}

test('check verifies all files without creating runtime, and rejects bad digests and download errors', async (t) => {
    const { root, fetch, digest } = fixture(t)
    await installEcovacsLive(root, true, digest)
    assert.equal(fetch.mock.callCount(), 14)
    await assert.rejects(installEcovacsLive(root), /校验失败/)
    fetch.mock.mockImplementationOnce(() => { throw new Error('private data') })
    await assert.rejects(installEcovacsLive(root, false, digest), { message: '无法下载 LICENSE，请检查到 GitHub 的网络连接。' })
    assert.deepEqual(readdirSync(root), [])
})

test('install includes the license, Chinese login and masked credentials and preserves existing files', async (t) => {
    const { root, target, digest } = fixture(t)
    await installEcovacsLive(root, false, digest)
    assert.equal(readFileSync(join(target, 'LICENSE'), 'utf8'), 'LICENSE')
    assert.equal(readFileSync(join(target, 'translations/en.json'), 'utf8'), 'translations/en.json')
    assert.equal(readFileSync(join(target, 'manifest.json'), 'utf8'), '{"requirements":["aiortc==1.17.2","other"]}')
    assert.equal(readFileSync(join(target, 'const.py'), 'utf8'), 'DEFAULT_COUNTRY = "CN"')
    assert.equal(JSON.parse(readFileSync(join(target, 'translations/zh-Hans.json'))).config.step.user.data.live_view_pin, '视频管家 PIN')
    const flow = readFileSync(join(target, 'config_flow.py'), 'utf8')
    assert.match(flow, /from homeassistant.helpers import selector/)
    assert.equal(flow.match(/TextSelectorType.PASSWORD/g).length, 2)
    const live = readFileSync(join(target, 'live_view.py'), 'utf8')
    assert.ok(live.includes('await self.remote_ice.flush(self.pc)'))
    assert.ok(live.includes('await self.remote_ice.receive(self.pc, payload)'))
    assert.match(readFileSync(join(target, 'remote_ice.py'), 'utf8'), /await pc.addIceCandidate/)
    assert.match(readFileSync(join(target, 'watch.py'), 'utf8'), /api\/appsvr\/akvs\/end_watch/)
    assert.match(readFileSync(join(target, 'signaling.py'), 'utf8'), /async def wait_for_frame/)
    assert.match(live, /watch: Watch \| None = None/)
    assert.equal(live.match(/\{info\.kinesis_host\}/g).length, 3)
    assert.ok(live.includes('"amazonaws.com.cn" if self.region.startswith("cn-") else "amazonaws.com"'))
    assert.throws(() => adaptKinesis(live), /地址与预期不符/)
    writeFileSync(join(target, 'client.py'), '# local')
    await assert.rejects(installEcovacsLive(root, false, digest), /已存在/)
    assert.equal(readFileSync(join(target, 'client.py'), 'utf8'), '# local')
    assert.deepEqual(readdirSync(join(root, 'runtime')), ['config'])
})

test('installation rejects linked paths', async (t) => {
    const { root, digest } = fixture(t)
    const outside = join(root, 'outside')
    mkdirSync(outside)
    mkdirSync(join(root, 'runtime'))
    symlinkSync(outside, join(root, 'runtime', 'config'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(installEcovacsLive(root, false, digest), /链接/)
    assert.deepEqual(readdirSync(outside), [])
})
