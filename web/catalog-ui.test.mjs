import assert from 'node:assert/strict'
import test from 'node:test'
import { createCatalog } from './public/catalog.js'

class Element {
    constructor(tag) { this.tag = tag }
    children = []
    textContent = ''
    set innerHTML(_) { throw new Error('Unsafe HTML') }
    setAttribute(name, value) { this[name] = value }
    append(...children) { this.children.push(...children) }
    replaceChildren(...children) { this.children = children }
    all() { return [this, ...this.children.flatMap(child => child.all())] }
    find(text) { return this.all().find(el => el.textContent === text) }
    first(tag) { return this.all().find(el => el.tag === tag) }
    click(text) {
        const el = this.find(text)
        assert.ok(el, 'Missing button ' + text)
        return el.onclick()
    }
}

const direct = { id: 'device+1', version: 2, room: '厨房', name: '<b>饮水机</b>', canWrite: true }
const reading = { options: [200, 300], volumeMl: 200, reportedAt: null, syncedAt: '2026-12-16T00:00:00Z' }
const report = {
    id: 'device-1', name: '水机', room: '厨房', haDeviceId: 'original',
    capabilities: ['read', 'control', 'video', 'diagnostics', 'automation'].map((kind, i) => ({
        kind, source: ['mixed', 'direct', 'none', 'ha', 'ha'][i], entityCount: i,
    })),
    pilot: { id: 'capability', version: 14, mode: 'ha', configured: true, matched: 3, mismatched: 0, canActivate: true },
}

function fixture(t, handle) {
    const original = { document: globalThis.document, window: globalThis.window }
    const board = new Element('section')
    const admin = new Element('section')
    const auth = { authenticated: true, sessionStamp: 'member', catalog: true, remote: false }
    const calls = []
    const browser = { confirm: t.mock.fn(() => true) }
    Object.assign(globalThis, {
        document: { head: new Element('head'), createElement: tag => new Element(tag) }, window: browser,
    })
    const app = createCatalog({
        byId: id => ({ 'direct-devices': board, 'device-catalog': admin })[id],
        session: () => auth,
        async jsonRequest(path, options) {
            const data = options.body ? JSON.parse(options.body) : undefined
            calls.push({ path, data, options })
            return handle(path, data)
        },
    })
    t.after(() => {
        app.clear()
        for (const [key, value] of Object.entries(original)) {
            if (value == null) delete globalThis[key]
            else globalThis[key] = value
        }
    })
    return { ...app, board, admin, auth, calls, browser }
}

function choose(board, value) {
    const select = board.first('select')
    select.value = String(value)
    select.onchange()
}

test('member scope is opt-in, private and independent of HA state', async t => {
    const ui = fixture(t, () => ({ devices: [direct] }))
    for (const state of [{ remote: true }, { catalog: false }, { authenticated: false }, { sessionStamp: '' }]) {
        const before = { ...ui.auth }
        Object.assign(ui.auth, state)
        await ui.load()
        ui.loadAdmin()
        assert.equal(ui.calls.length, 0)
        assert.ok(ui.board.hidden && ui.admin.hidden)
        Object.assign(ui.auth, before)
    }
    ui.auth.trusted = { deviceAuth: 'offline' }
    await ui.load()
    assert.deepEqual(ui.calls.map(c => c.path), ['/api/direct'])
    assert.ok(ui.board.find('厨房 · <b>饮水机</b>'))
    assert.ok(!ui.board.first('select'))
    assert.equal(ui.calls[0].options.cache, 'no-store')
    assert.equal(ui.calls[0].options.redirect, 'error')
})

test('water preset requires explicit read, an offered choice and confirmation; never retries after lost response', async t => {
    const fail = Promise.withResolvers()
    const ui = fixture(t, (path, data) => data ? fail.promise : path.includes('?') ? reading : { devices: [direct] })
    await ui.load()
    const { board, calls } = ui
    await board.click('读取预设')
    assert.equal(calls[1].path, '/api/direct?id=device%2B1')
    assert.ok(board.all().some(e => /直连预设 200 毫升.*设备上报 未提供/.test(e.textContent)))
    assert.equal(board.find('修改预设').disabled, true)
    choose(board, 999)
    await board.click('修改预设')
    assert.equal(ui.browser.confirm.mock.callCount(), 0)
    choose(board, 300)
    ui.browser.confirm.mock.mockImplementationOnce(() => false)
    await board.click('修改预设')
    assert.equal(calls.length, 2)
    const apply = board.find('修改预设')
    const pending = apply.onclick()
    await apply.onclick()
    assert.equal(calls.length, 3)
    assert.equal(calls[2].options.method, 'POST')
    const { operationId, ...data } = calls[2].data
    assert.match(operationId, /^[a-f0-9-]{36}$/)
    assert.deepEqual(data, { id: direct.id, version: direct.version, volumeMl: 300, confirmed: true, sessionStamp: 'member' })
    fail.reject(new Error('连接中断。'))
    await pending
    assert.equal(calls.length, 3)
    assert.ok(board.all().some(e => e.textContent.includes('不要重复发送')))
    assert.ok(!board.all().some(e => e.textContent.includes('300')))
    assert.ok(!board.first('select'))
    await apply.onclick()
    assert.equal(calls.length, 3)
})

test('read-only cards and detached cards cannot issue writes after logout or account replacement', async t => {
    const wait = Promise.withResolvers()
    let list = [{ ...direct, canWrite: false }]
    const ui = fixture(t, path => path.includes('?') ? reading : list ? { devices: list } : wait.promise)
    await ui.load()
    await ui.board.click('读取预设')
    assert.ok(ui.board.find('当前只读。'))
    assert.ok(!ui.board.first('select'))
    list = [direct]
    await ui.load()
    await ui.board.click('读取预设')
    choose(ui.board, 300)
    ui.auth.sessionStamp = 'changed'
    await ui.board.click('修改预设')
    assert.ok(!ui.calls.some(c => c.data))
    assert.ok(ui.board.hidden)
    list = null
    const pending = ui.load()
    ui.clear()
    assert.ok(ui.calls.at(-1).options.signal.aborted)
    wait.resolve({ devices: [direct] })
    await pending
    assert.ok(ui.board.hidden)
    assert.equal(ui.board.children.length, 0)
})

test('backgrounding during a read or an administrator request discards both results and aborts the requests', async t => {
    const wait = Promise.withResolvers()
    const ui = fixture(t, path => path === '/api/direct' ? { devices: [direct] } : wait.promise)
    await ui.load()
    ui.loadAdmin()
    const reading = ui.board.click('读取预设')
    const listing = ui.admin.click('打开设备目录')
    document.hidden = true
    wait.resolve({ devices: [report], options: [200, 300], volumeMl: 300 })
    await Promise.all([reading, listing])
    assert.ok(ui.calls.slice(-2).every(c => c.options.signal.aborted))
    assert.equal(ui.board.children.length + ui.admin.children.length, 0)
    assert.ok(ui.board.hidden && ui.admin.hidden)
    await ui.load()
    assert.equal(ui.calls.length, 3)
})

test('authorization denied while submitting immediately hides the old grant; a late post after clear leaves no receipt', async t => {
    const wait = Promise.withResolvers()
    let denied = true
    const ui = fixture(t, (path, data) => {
        if (!data) return path.includes('?') ? reading : { devices: [direct] }
        if (denied) throw Object.assign(new Error('unauthorized'), { status: 403 })
        return wait.promise
    })
    await ui.load()
    await ui.board.click('读取预设')
    choose(ui.board, 300)
    await ui.board.click('修改预设')
    assert.ok(!ui.board.first('article'))
    assert.ok(ui.board.find('重新检查'))
    denied = false
    await ui.board.click('重新检查')
    await ui.board.click('读取预设')
    choose(ui.board, 300)
    const writing = ui.board.click('修改预设')
    ui.clear()
    wait.resolve({ status: 'updated', message: '已回读预设。' })
    await writing
    assert.ok(ui.board.hidden && ui.board.children.length === 0)
    assert.ok(ui.calls.at(-1).options.signal.aborted)
})

test('only metadata renews while visible; an expired, delayed grant cannot revive the old view', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const wait = Promise.withResolvers()
    let count = 0
    const ui = fixture(t, () => ++count === 3 ? wait.promise : { devices: [direct] })
    await ui.load()
    const button = ui.board.find('读取预设')
    t.mock.timers.tick(25_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(button, ui.board.find('读取预设'))
    t.mock.timers.tick(25_000)
    t.mock.timers.tick(5_000)
    await button.onclick()
    wait.resolve({ devices: [direct] })
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(!ui.board.find('读取预设'))
    assert.ok(ui.board.find('重新检查'))
    assert.deepEqual(ui.calls.map(c => c.path), Array(3).fill('/api/direct'))
    ui.clear()
    t.mock.timers.tick(30_000)
    assert.equal(ui.calls.length, 3)
})

test('same-label devices keep separate targets, a confirmed result comes from the server and revocation clears both', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let devices = [{ ...direct, id: 'one' }, { ...direct, id: 'two' }]
    const ui = fixture(t, (path, data) => data
        ? { status: 'updated', message: '已回读预设。' }
        : path.includes('?') ? reading : { devices })
    await ui.load()
    const [, second] = ui.board.all().filter(el => el.tag === 'article')
    assert.ok(second.find('厨房 · <b>饮水机</b> · two'))
    await second.click('读取预设')
    choose(second, 300)
    await second.click('修改预设')
    assert.equal(ui.calls.at(-1).data.id, 'two')
    assert.match(ui.browser.confirm.mock.calls[0].arguments[0], /two/)
    assert.ok(second.find('已回读预设。'))
    devices = []
    t.mock.timers.tick(25_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(ui.board.children.length, 0)
    assert.ok(ui.board.hidden)
})

test('administrator requests the report on demand and acknowledges conflicts before switching', async t => {
    const history = { owners: 2, rows: 20, linked: 10, references: 12, conflicts: 2, unresolved: 1, ambiguous: 1,
        invalid: 0, pendingApprovals: 1, legacySchedules: 3 }
    const ui = fixture(t, (path, data) => {
        if (data) return { message: '切换已生效。' }
        return path === '/api/direct' ? { devices: [] } : { devices: [report], history }
    })
    const { admin, calls } = ui
    ui.loadAdmin()
    assert.equal(calls.length, 0)
    await admin.click('打开设备目录')
    assert.equal(calls.length, 1)
    assert.ok(admin.find('历史引用预检 · 2 项待处理'))
    assert.ok(admin.find('HA 与直连 · 0 个实体'))
    assert.equal(admin.all().filter(el => el.tag === 'dt').length, 5)
    assert.ok(admin.find('HA 编号 original'))
    assert.ok(admin.all().some(e => e.textContent.includes('一次对照只核对当前档位')))
    assert.ok(admin.all().some(e => /确认设备映射.*无冲突/.test(e.textContent)))
    await admin.click('切换到直连')
    assert.equal(calls.length, 1)
    const check = admin.first('input')
    check.checked = true
    check.onchange()
    await admin.click('切换到直连')
    assert.equal(calls[1].path, '/api/catalog')
    assert.deepEqual(calls[1].data, { action: 'activate', id: 'capability', version: 14, confirmed: true, sessionStamp: 'member' })
    assert.deepEqual(calls.slice(2).map(c => c.path), ['/api/direct', '/api/catalog'])
    assert.equal(ui.browser.confirm.mock.callCount(), 1)
})

test('admin offers only the route-specific actions; no blind rollback or stale authorization', async t => {
    const pilot = { ...report.pilot, mode: 'direct', granted: true, eligible: true }
    const ui = fixture(t, (_, data) => data ? { message: '只读对照完成。' } : { devices: [{ ...report, pilot,
        capabilities: [{ kind: 'control', source: pilot.mode, entityCount: 1 }] }] })
    const { admin, calls } = ui
    ui.loadAdmin()
    await admin.click('打开设备目录')
    assert.ok(admin.find('授权本人直连'))
    assert.ok(admin.find('撤销全部授权'))
    assert.ok(admin.find('冻结写入'))
    assert.ok(!admin.find('退回 HA'))
    const old = admin.find('冻结写入')
    pilot.mode = 'frozen'
    pilot.unresolved = true
    await admin.click('只读对照')
    assert.equal(calls[1].data.action, 'compare')
    assert.ok(calls.every(c => c.path === '/api/catalog'))
    assert.ok(!admin.find('退回 HA'))
    assert.ok(admin.find('确认已核对实机'))
    assert.ok(admin.find('已冻结 · 1 个实体'))
    pilot.unresolved = false
    await admin.click('确认已核对实机')
    assert.ok(admin.find('退回 HA').disabled)
    assert.ok(!admin.find('确认已核对实机'))
    const count = calls.length
    await old.onclick()
    assert.equal(calls.length, count)
    ui.clearAdmin()
    assert.ok(admin.hidden)
    assert.equal(admin.children.length, 0)
})
