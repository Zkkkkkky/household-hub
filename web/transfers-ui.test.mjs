import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { createTransfers } from './public/transfers.js'

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8')
const app = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8')
const file = {
    id: '59666c2e-cc93-4f64-b313-95c60fd3d18a', name: '笔记 & #1.txt', size: 3072,
    createdAt: '2026-12-18T01:02:00Z', expiresAt: '2026-12-21T01:02:00Z',
}
const view = {
    sessionStamp: 'current', files: [file], usedBytes: 3072, quotaBytes: 1024 ** 3,
    maxFileBytes: 1024 ** 2, retentionHours: 72, maxFiles: 200,
}

class Node extends EventTarget {
    children = []
    dataset = {}
    classList = new Set()
    constructor(tag, className, textContent) {
        super()
        Object.assign(this, { tag, className, textContent })
        this.classList.remove = this.classList.delete
    }
    setAttribute(name, value) { this[name] = value }
    append(...nodes) { this.children.push(...nodes) }
    insertBefore(node, before) { this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node) }
    removeChild(node) { this.children.splice(this.children.indexOf(node), 1) }
    click() { this.dispatchEvent(new Event('click')) }
    showModal() { this.open = true }
    close() { this.open = false; setImmediate().then(() => this.dispatchEvent(new Event('close'))) }
    get text() { return [this.textContent, ...this.children.map(node => node.text || node)].join(' ') }
}

function fixture({ jsonRequest = async () => view, androidShell = false } = {}) {
    const nodes = new Map()
    function byId(id) {
        assert.ok(html.includes('id="' + id + '"'), id)
        if (!nodes.has(id)) nodes.set(id, new Node())
        return nodes.get(id)
    }
    const state = { stamp: 'current', expired: false }
    const panel = createTransfers({
        byId, androidShell, jsonRequest, element: (...args) => new Node(...args), lineIcon: () => new Node('svg'),
        sessionStamp: () => state.stamp, onExpired: () => { state.expired = true },
    })
    const get = key => byId('transfer-' + key)
    return {
        ...panel, get, state, list: get('list'),
        actions: () => get('list').children[0].children.at(-1).children,
        choose(...files) {
            get('input').files = files
            get('input').dispatchEvent(new Event('change'))
        },
    }
}

function uploads(t) {
    const calls = []
    const original = globalThis.XMLHttpRequest
    t.after(() => {
        if (original === undefined) delete globalThis.XMLHttpRequest
        else globalThis.XMLHttpRequest = original
    })
    globalThis.XMLHttpRequest = class {
        headers = {}
        upload = {}
        open(method, path) { this.method = method; this.path = path }
        setRequestHeader(name, value) { this.headers[name] = value }
        send(data) { this.data = data; calls.push(this) }
        abort() { this.aborted = true; this.onabort(); this.onloadend() }
        finish(status, response) { this.status = status; this.response = response; this.onload(); this.onloadend() }
    }
    return calls
}

test('only the active local transfer tab with a current grant and compatible shell loads the module', async () => {
    const code = app.slice(app.indexOf('function transferStamp()'), app.indexOf('async function showMemory()'))
        .replace("import('./transfers.js')", 'loadModule()')
    const ctx = {
        state: { session: { authenticated: true, transfers: true } },
        getSessionStamp: () => 'current', transferPanel: {}, androidShell: false, navigator: { userAgent: '' },
        byId: () => ({}), element: null, lineIcon: null, jsonRequest: null, switchAccount() {},
    }
    let calls = 0
    ctx.loadModule = () => { calls++; return { createTransfers: () => ({ load() {} }) } }
    const show = runInNewContext('let transfers; ' + code + '; showTransfers', ctx)
    for (const patch of [{ remote: true }, { authenticated: false }, { transfers: false }, { transfers: undefined }]) {
        ctx.state.session = { authenticated: true, transfers: true, ...patch }
        await show()
    }
    ctx.state.session.transfers = true
    ctx.transferPanel.hidden = true
    await show()
    ctx.transferPanel.hidden = false
    ctx.androidShell = true
    await show()
    assert.equal(calls, 0)
    ctx.navigator.userAgent = 'HouseholdAndroid/1 HouseholdTransfer/1'
    await show()
    assert.equal(calls, 1)
})

test('lists actual limits and expiry and uses a same-origin attachment or the Android save action', async () => {
    for (const androidShell of [true, false]) {
        const ui = fixture({ androidShell })
        await ui.load()
        assert.equal(ui.get('usage').textContent, '已用 3 KB / 1 GB')
        assert.match(ui.get('limits').textContent, /1\sMB.*3 天/)
        assert.equal(ui.get('count').textContent, '1 / 200')
        assert.ok(ui.list.text.includes(file.name))
        assert.match(ui.list.text, /到期/)
        const [link] = ui.actions()
        assert.equal(link.href, androidShell ? 'household://transfer/' + file.id + '?name=' + encodeURIComponent(file.name)
            : '/api/transfers/' + file.id)
        assert.equal(link.download, androidShell ? undefined : file.name)
    }
})

test('delete requires confirmation and reloads the server list before displaying the new count', async () => {
    const calls = []
    const ui = fixture({ jsonRequest: async (path, options) => {
        if (options.method === 'POST') {
            calls.push(path)
            return { sessionStamp: 'current', deleted: true }
        }
        return calls.length ? { ...view, files: [], usedBytes: 0 } : view
    } })
    await ui.load()
    ui.actions()[1].click()
    assert.equal(ui.get('dialog').open, true)
    assert.equal(ui.get('confirm-name').textContent, file.name)
    ui.get('cancel').click()
    assert.deepEqual(calls, [])
    ui.actions()[1].click()
    ui.get('delete').click()
    await setImmediate()
    assert.deepEqual(calls, ['/api/transfers/' + file.id + '/delete'])
    assert.equal(ui.get('empty').hidden, false)
    assert.equal(ui.get('meter').value, 0)
    assert.equal(ui.list.children.length, 0)
})

test('incoming transfers coalesce during reads, defer to the confirmation dialog and preserve existing controls', async () => {
    const deferred = Promise.withResolvers()
    const second = { ...file, id: '59666c2e-cc93-4f64-b313-95c60fd3d18b', name: '来自手机.txt' }
    const replies = [view, deferred.promise, { ...view, files: [second, file] }, view]
    const ui = fixture({ jsonRequest: async () => replies.shift() })
    await ui.load()
    const first = ui.list.children[0]
    const delayed = ui.load()
    await ui.load()
    await ui.load()
    deferred.resolve(view)
    await delayed
    await setImmediate()
    assert.equal(ui.list.children.length, 2)
    assert.equal(ui.list.children[1], first)
    ui.actions()[1].click()
    await ui.load()
    assert.equal(ui.get('confirm-name').textContent, second.name)
    assert.equal(replies.length, 1)
    ui.get('cancel').click()
    await setImmediate()
    assert.deepEqual(ui.list.children, [first])
    assert.equal(replies.length, 0)
})

test('batch upload streams each file with the stamp, shows progress and retains per-file failures', async t => {
    const calls = uploads(t)
    const ui = fixture()
    await ui.load()
    const empty = new File([], file.name)
    ui.choose({ size: view.maxFileBytes + 1, name: 'too-big' }, empty, new File(['x'], 'failed'))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, 'POST')
    assert.equal(calls[0].path, '/api/transfers')
    assert.equal(calls[0].data, empty)
    assert.deepEqual(calls[0].headers, {
        'X-Dashboard-Session': 'current', 'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
    })
    calls[0].finish(201, { sessionStamp: 'current', file })
    await setImmediate()
    calls[1].upload.onprogress({ lengthComputable: true, loaded: 3, total: 4 })
    assert.equal(ui.get('bar').value, 75)
    calls[1].finish(413, { error: '已满' })
    await setImmediate()
    assert.match(ui.get('error').textContent, /too-big.*上限.*failed.*已满/s)
    assert.match(ui.get('feedback').textContent, /1 \/ 3/)
    assert.equal(ui.get('pick').disabled, false)
})

test('drop, cancellation and logout stop the queue and clear private UI even with a delayed reply', async t => {
    const calls = uploads(t)
    const delayed = Promise.withResolvers()
    let reads = 0
    const ui = fixture({ jsonRequest: async () => ++reads === 3 ? delayed.promise : view })
    await ui.load()
    const drop = Object.assign(new Event('drop', { cancelable: true }), { dataTransfer: { files: [file, file] } })
    ui.get('drop').dispatchEvent(drop)
    assert.equal(drop.defaultPrevented, true)
    ui.get('stop').click()
    await setImmediate()
    assert.equal(calls[0].aborted, true)
    assert.equal(calls.length, 1)
    assert.match(ui.get('feedback').textContent, /已停止/)
    const late = ui.load()
    ui.choose(file, file)
    ui.reset()
    delayed.resolve(view)
    await late
    await setImmediate()
    assert.equal(calls.length, 2)
    assert.equal(calls[1].aborted, true)
    assert.equal(ui.list.children.length, 0)
    assert.equal(ui.get('current').textContent, '')
    assert.equal(ui.get('content').hidden, true)
})

test('preflights the remaining quota and count while allowing a smaller file later in the batch', async t => {
    const calls = uploads(t)
    const ui = fixture({ jsonRequest: async () => ({ ...view, maxFiles: 2, quotaBytes: view.usedBytes + 1 }) })
    await ui.load()
    ui.choose(new File(['xx'], 'too-large'), new File(['x'], 'fits'), new File([], 'too-many'))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].data.name, 'fits')
    calls[0].finish(201, { sessionStamp: 'current', file })
    await setImmediate()
    assert.equal(calls.length, 1)
    assert.match(ui.get('error').textContent, /too-large.*空间不足.*too-many.*文件数/s)
})

test('stale stamps, locked accounts and permission changes never leave a private listing behind', async () => {
    for (const status of [401, 403, 423, 'mismatch']) {
        let allowed = true
        const ui = fixture({ jsonRequest: async () => {
            if (allowed) return view
            if (status === 'mismatch') return { ...view, sessionStamp: 'other' }
            throw Object.assign(new Error('无权访问'), { status })
        } })
        await ui.load()
        allowed = false
        await ui.load()
        assert.equal(ui.list.children.length, 0)
        assert.equal(ui.get('usage').textContent, '')
        assert.equal(ui.get('pick').disabled, true)
        assert.equal(ui.state.expired, status === 401 || status === 'mismatch')
    }
})
