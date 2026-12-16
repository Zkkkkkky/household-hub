import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
    existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { syncComponents } from '../sync-components.mjs'

const names = ['household_ecovacs', 'household_philips_water', 'household_camera']
const latest = { household_ecovacs: '0.2.1', household_philips_water: '0.2.0', household_camera: '0.2.0' }

function releaseHash(domain, version) {
    const manifest = JSON.stringify({ domain, version })
    return createHash('sha256')
        .update(`manifest.json\0${manifest}\n\0translations/zh.json\0"管家"\n\0`)
        .digest('hex')
}

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'household-components-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const runtime = join(root, 'runtime')
    const sources = join(root, 'home-assistant', 'custom_components')
    const installed = join(runtime, 'config', 'custom_components')
    const previous = {
        household_ecovacs: [releaseHash(names[0], '0.1.0'), releaseHash(names[0], '0.2.0')],
        household_philips_water: [releaseHash(names[1], '0.1.0')],
        household_camera: [releaseHash(names[2], '0.1.0')],
    }
    function populate(base, version, eol) {
        for (const name of names) {
            const target = join(base, name)
            const manifest = JSON.stringify({ domain: name, version: version ?? latest[name] })
            mkdirSync(join(target, 'translations'), { recursive: true })
            mkdirSync(join(target, '__pycache__'))
            writeFileSync(join(target, '__pycache__', 'stale.pyc'), 'cache')
            writeFileSync(join(target, 'translations', 'zh.json'), '"管家"' + eol)
            writeFileSync(join(target, 'manifest.json'), manifest + eol)
        }
    }
    populate(sources, null, '\n')
    return { root, sources, runtime, installed, previous, install: (version) => populate(installed, version, '\r\n') }
}

test('install missing components and keep matching installations untouched', (t) => {
    const { root, installed } = fixture(t)
    assert.deepEqual(syncComponents(root).map((r) => r.status), names.map(() => 'installed'))
    const target = join(installed, names[0])
    assert.equal(existsSync(join(target, '__pycache__')), false)
    const file = join(target, 'translations', 'zh.json')
    writeFileSync(file, '"管家"\r\n')
    assert.deepEqual(syncComponents(root).map((r) => r.status), names.map(() => 'current'))
    assert.equal(readFileSync(file, 'utf8'), '"管家"\r\n')
})

test('a known previous release is backed up outside config before replacement', (t) => {
    const { root, runtime, installed, previous, install } = fixture(t)
    install('0.1.0')
    const results = syncComponents(root, previous)
    for (const { status, backup, name } of results) {
        assert.equal(status, 'upgraded')
        assert.equal(dirname(dirname(backup)), runtime)
        assert.equal(JSON.parse(readFileSync(join(backup, 'manifest.json'))).version, '0.1.0')
        assert.equal(JSON.parse(readFileSync(join(installed, name, 'manifest.json'))).version, latest[name])
        assert.equal(existsSync(join(backup, '__pycache__', 'stale.pyc')), true)
        assert.equal(existsSync(join(installed, name, '__pycache__')), false)
    }
    assert.deepEqual(syncComponents(root, previous).map((r) => r.status), names.map(() => 'current'))
    assert.equal(readdirSync(runtime).length, 2)
})

test('upgrade only Ecovacs from 0.2.0 and keep its original files in the backup', (t) => {
    const { root, installed, install, previous } = fixture(t)
    install('0.2.0')
    const results = syncComponents(root, previous)
    assert.deepEqual(results.map((r) => r.status), ['upgraded', 'current', 'current'])
    assert.equal(JSON.parse(readFileSync(join(results[0].backup, 'manifest.json'))).version, '0.2.0')
    assert.equal(JSON.parse(readFileSync(join(installed, names[0], 'manifest.json'))).version, '0.2.1')
    assert.equal(existsSync(join(installed, names[1], '__pycache__', 'stale.pyc')), true)
    assert.deepEqual(syncComponents(root, previous).map((r) => r.status), names.map(() => 'current'))
})

test('preserve a modified Ecovacs 0.2.0 installation', (t) => {
    const { root, runtime, installed, install, previous } = fixture(t)
    install('0.2.0')
    const extra = join(installed, names[0], 'local.py')
    writeFileSync(extra, '# local')
    assert.deepEqual(syncComponents(root, previous).map((r) => r.status), ['modified', 'current', 'current'])
    assert.equal(readFileSync(extra, 'utf8'), '# local')
    assert.deepEqual(readdirSync(runtime), ['config'])
})

test('local edits and extra files are preserved even if the reported version matches', (t) => {
    const { root, runtime, installed, install, previous } = fixture(t)
    install('0.1.0')
    const edited = join(installed, names[0], 'translations', 'zh.json')
    const extra = join(installed, names[1], 'local.py')
    writeFileSync(edited, '"changed"')
    writeFileSync(extra, '# local')
    assert.deepEqual(syncComponents(root, previous).map((r) => r.status), ['modified', 'modified', 'upgraded'])
    assert.equal(readFileSync(edited, 'utf8'), '"changed"')
    assert.equal(readFileSync(extra, 'utf8'), '# local')
    assert.equal(readdirSync(runtime).length, 2)
})

test('camera upgrades preserve unrecognized files even when the old version is known', t => {
    const { root, installed, previous, install } = fixture(t)
    install('0.1.0')
    const extra = join(installed, 'household_camera', 'custom.py')
    writeFileSync(extra, '# local')
    assert.equal(syncComponents(root, previous)[2].status, 'modified')
    assert.equal(readFileSync(extra, 'utf8'), '# local')
})

for (const location of ['parent', 'target', 'nested', 'source']) {
    test(`refuse directory links at ${location}`, (t) => {
        const { root, runtime, installed, sources } = fixture(t)
        const outside = join(root, 'other')
        const path = {
            parent: runtime,
            target: join(installed, names[0]),
            nested: join(installed, names[0], 'extra'),
            source: join(sources, names[0], 'extra'),
        }[location]
        mkdirSync(outside)
        mkdirSync(dirname(path), { recursive: true })
        symlinkSync(outside, path, process.platform === 'win32' ? 'junction' : 'dir')
        assert.throws(() => syncComponents(root), /不是普通目录|链接或特殊文件/)
        assert.deepEqual(readdirSync(outside), [])
    })
}
