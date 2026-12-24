import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { applyChanges } from './public/device-view.js'
import { createPs5Center } from './public/ps5-center.js'

const app = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const section = (first, after) => app.slice(app.indexOf(first), app.indexOf(after, app.indexOf(first)))
const stamp = 'mock-member'
const light = { id: 'lamp', name: '灯', entities: [] }
const sample = (kind, status, values) => ({
    id: kind, name: kind, room: '游戏与网络', controlBlocked: true,
    lanStatus: { kind, status, checkedAt: '2026-01-02T10:11:12Z', ...values },
    entities: [{ id: 'result', domain: 'sensor' }, ...(values.latencyMs == null ? [] : [{ id: 'latency', domain: 'sensor' }])],
})
const gateway = sample('gateway', '局域网可达', { reachable: true, latencyMs: 1.3, detail: '未检测宽带连接。' })
const standby = sample('ps5', '待机', { reachable: true, canWake: true, detail: '检测到待机。' })

class Element extends EventTarget {
    children = []
    dataset = {}
    classList = { add: (...names) => { this.className += ' ' + names.join(' ') } }
    setAttribute(name, value) { this[name] = value }
    append(...nodes) { this.children.push(...nodes) }
    replaceChildren(...nodes) { this.children = nodes }
    ownerDocument = { createElementNS: () => new Element() }
    focus() {}
    find(predicate) {
        if (predicate(this)) return this
        for (const node of this.children) {
            const found = node.find(predicate)
            if (found) return found
        }
    }
    querySelector(selector) {
        const [first, nested] = selector.split(' ')
        const item = this.find(node => first.startsWith('.') ? node.className?.split(' ').includes(first.slice(1)) : node.tag === first)
        return nested ? item?.querySelector(nested) : item
    }
    contains() { return false }
    get childElementCount() { return this.children.length }
    get text() { return [this.textContent, ...this.children.map(child => child.text)].join(' ') }
}

const online = sample('ps5', '已开机', { gameCenter: true, canStandby: true, standbyEnabled: true, reachable: true })
const report = {
    monitor: { enabled: true, paired: true, checkedAt: '2026-01-02T10:11:12Z', uptimeMinutes: 135, coverageMinutes: 487,
        lastHour: { samples: 2, unknown: 1, lossPct: 50, peakMs: 2.3 },
        history: [{ at: '2026-01-02T10:10:12Z', latencyMs: null, lossPct: 100, state: 'unknown' },
            { at: '2026-01-02T10:11:12Z', latencyMs: 2.3, lossPct: 0, state: 'on' }] },
    psn: { source: 'console', status: 'not_configured', gameTitle: '来自主机的游戏名' },
    network: { uu: { status: '热点可见', signalPct: 0 }, gateways: [{ name: '主网关', status: '可达', latencyMs: 0.8 }] },
}

function centerFixture() {
    const host = new Element()
    const calls = [], writes = []
    const mock = {
        device: online, report, refreshes: 0,
        prepare: () => ({ confirmationId: 'test-id', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
        standby: () => ({ status: 'updated', message: '主机已进入待机。' }),
    }
    const center = createPs5Center({
        host, current: () => mock.device, sessionStamp: stamp, operationId: () => 'op-' + writes.length,
        element: (tag, className, textContent) => Object.assign(new Element(), { tag, className, textContent }),
        formatTime: value => new Date(value).toISOString().slice(11, 19),
        refresh: () => mock.refreshes++, expired: () => { mock.device = null },
        request: async path => { calls.push(path); return { ok: false } },
        jsonRequest: async (path, options) => {
            calls.push(path)
            if (path === '/api/devices/control') {
                const body = JSON.parse(options.body)
                writes.push(body)
                return body.action === 'prepare_standby' ? mock.prepare() : mock.standby()
            }
            return mock.report
        },
    })
    const find = text => host.find(node => node.textContent === text)
    const click = async text => {
        const button = find(text)
        assert.ok(button && !button.disabled, 'expected enabled ' + text)
        button.dispatchEvent(new Event('click'))
        await new Promise(resolve => setImmediate(resolve))
    }
    return { ...center, host, mock, calls, writes, find, click }
}

test('PS5 center is scoped to a local gameCenter grant, independent of the remote wake permission', () => {
    const ui = fixture()
    assert.match(ui.createCard(online).text, /游戏中心/)
    assert.doesNotMatch(ui.createCard(standby).text, /游戏中心/)
    ui.state.session.appSession = true
    assert.match(ui.createCard(online).text, /游戏中心/)
    ui.state.session.remote = true
    assert.doesNotMatch(ui.createCard(online).text, /游戏中心/)
    ui.renderDetails(online)
    assert.doesNotMatch(ui.byId('detail-entities').text, /进入待机|游戏中心/)
})

test('center separates console titles from PSN, accounts for coverage and fetches covers only when offered', async () => {
    const ui = centerFixture()
    await ui.update()
    assert.deepEqual(ui.calls, ['/api/ps5/center?deviceId=ps5'])
    for (const text of ['PS5 当前应用', '来自主机的游戏名', '授权 PSN', '2 小时 15 分钟', '8 小时 7 分钟',
        '开机时长包括主机空闲时间', '2.3 ms', '0%', '状态未知', '100%', '热点可见', '信号 0%', '主网关', '0.8 ms',
        '2 次网络采样', '平均丢包 50%', '主机状态未知 1 次']) {
        assert.ok(ui.host.text.includes(text), text)
    }
    ui.mock.report = { psn: { status: 'ok', source: 'psn', gameTitle: '测试游戏', hasCover: true,
        trophies: { platinum: 0, gold: 1, silver: 108, bronze: 235 } }, monitor: { enabled: true, paired: false } }
    await ui.update()
    assert.equal(ui.calls.at(-1), '/api/ps5/cover?deviceId=ps5')
    assert.match(ui.host.text, /PSN 账号当前游戏.*测试游戏.*PSN 账号奖杯总数.*白金 0.*铜 235/)
    assert.equal(ui.host.querySelector('.ps5-cover').hidden, true)
    assert.match(ui.host.text, /配对 PS5/)
    assert.doesNotMatch(ui.host.text, /来自主机|热点可见|2\.3 ms/)
    ui.mock.report = { psn: null, monitor: { enabled: true, paired: true, history: [null] }, network: null }
    await ui.update()
    assert.match(ui.host.text, /暂无有效延迟读数/)
    assert.doesNotMatch(ui.host.text, /NaN|undefined|账号奖杯总数|0 ms/)
    ui.close()
})

test('agent standby prompt is informational; cancellation sends no command and a second explicit click uses its own operation id', async () => {
    const ui = centerFixture()
    ui.mock.report = { ...report, pendingStandby: true }
    await ui.update()
    assert.match(ui.host.text, /管家请求待机/)
    assert.equal(ui.writes.length, 0)
    await ui.click('进入待机')
    assert.match(ui.host.text, /中断游戏或串流/)
    const first = ui.find('确认待机')
    await ui.click('取消')
    await ui.click('进入待机')
    first.dispatchEvent(new Event('click'))
    assert.equal(ui.writes.length, 2)
    await ui.click('确认待机')
    const target = { deviceId: online.id, sessionStamp: stamp }
    assert.deepEqual(ui.writes, [
        { ...target, action: 'prepare_standby', operationId: 'op-0' },
        { ...target, action: 'prepare_standby', operationId: 'op-1' },
        { ...target, action: 'standby', operationId: 'op-2', confirmationId: 'test-id' },
    ])
    assert.match(ui.host.text, /主机已进入待机/)
    assert.equal(ui.mock.refreshes, 1)
    ui.close()
})

test('standby rejects stale confirmation, expired tickets, a missing grant, duplicate submission and late responses', async () => {
    for (const mode of ['expired', 'disabled', 'revoked', 'member', 'closed', 'unconfirmed']) {
        const ui = centerFixture()
        await ui.update()
        if (mode === 'expired') ui.mock.prepare = () => ({ confirmationId: 'expired', expiresAt: '2000-01-01T00:00:00Z' })
        if (mode === 'disabled') {
            ui.mock.device = sample('ps5', '已开机', { gameCenter: true, canStandby: true, standbyEnabled: false })
            await ui.update()
            assert.equal(ui.find('进入待机'), undefined)
            assert.match(ui.host.text, /Windows 管家配置 → 游戏与网络 → PS5 唤醒、待机与配对 → 添加待机权限/)
            ui.close()
            continue
        }
        await ui.click('进入待机')
        const confirm = ui.find('确认待机')
        if (mode === 'expired') assert.equal(confirm, undefined)
        if (mode === 'revoked') {
            ui.mock.device = standby
            await ui.update()
            assert.equal(ui.find('确认待机'), undefined)
        }
        if (mode === 'member') ui.mock.device = null
        if (mode === 'closed') ui.close()
        if (mode === 'unconfirmed') ui.mock.standby = () => ({ status: 'unconfirmed', message: '待机结果暂未确认。' })
        confirm?.dispatchEvent(new Event('click'))
        confirm?.dispatchEvent(new Event('click'))
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(ui.writes.length, mode === 'unconfirmed' ? 2 : 1)
        assert.doesNotMatch(ui.host.text, /主机已进入待机/)
        if (mode === 'unconfirmed') assert.match(ui.host.text, /待机结果暂未确认/)
        ui.close()
    }
    const ui = centerFixture()
    const stale = Promise.withResolvers()
    ui.mock.report = stale.promise
    const request = ui.update()
    ui.close()
    stale.resolve({ ...report, psn: { hasCover: true, gameTitle: '旧游戏' } })
    await request
    assert.equal(ui.calls.length, 1)
    assert.equal(ui.host.childElementCount, 0)
})

function fixture() {
    const nodes = new Map()
    const byId = key => {
        if (!nodes.has(key)) nodes.set(key, new Element())
        return nodes.get(key)
    }
    const state = {
        session: { authenticated: true, dashboardVersion: 3, lanStatus: true, sessionStamp: stamp },
        snapshot: { epoch: 'view', revision: 1, devices: [light, gateway] }, detailId: 'gateway',
    }
    const detailDialog = { open: true, close() { this.open = false } }
    const noop = () => {}
    const context = {
        state, byId, detailDialog, document: { createElement: () => new Element(), createElementNS: () => new Element() },
        homeCamera: {}, detailCamera: {}, robotVideo: { render: noop }, deviceGroups: new Element(),
        detailEntities: byId('detail-entities'), renderSession: noop, renderDevices: noop, renderCameraView: noop,
        stopHaCameras: noop, renderHomeCamera: noop, syncControlStatus: noop, missedDeviceEvent: null,
        initialReading: false, deviceGeneration: 0, controlFeedback: new Map(), controlDrafts: new Map(),
        pendingActions: [], renderPendingActions: noop, pendingStamp: null, persona: { render: noop },
        AbortSignal, operationId: () => 'mock-operation',
    }
    const code = [
        section('const clock =', 'async function request('),
        section('function roomOf(', 'function isMatch('),
        section('function refreshAfterControl(', 'function syncControlStatus('),
        section('function hasGameCenter(', 'function openDetails('),
        section('function resetDeviceView(', 'let waterGeneration'),
        section('async function loadDevices(', 'function messageNode('),
        section('async function verifySession()', 'function appLoginMode('),
        '({ createCard, renderDetails, renderDeviceSnapshot, resetDeviceView, loadDevices, verifySession, wakePs5 })',
    ].join('\n')
    return { ...runInNewContext(code, context), context, byId, state, detailDialog }
}

function wakeFixture() {
    const ui = fixture()
    ui.state.detailId = standby.id
    ui.state.snapshot.devices = [gateway, standby]
    ui.renderDetails(standby)
    const row = () => ui.byId('detail-entities').children[0]
    const button = () => row().children.find(node => node.className?.includes('ps5-wake'))
    return { ...ui, row, button }
}

test('wake is available only on an authorized PS5, including a local App session', () => {
    const ui = wakeFixture()
    assert.equal(ui.button().textContent, '唤醒 PS5')
    for (const [kind, canWake] of [['ps5', false], ['ps5', 'true'], ['ps5', undefined], ['uu', true], ['gateway', true]]) {
        ui.renderDetails(sample(kind, '待机', { canWake }))
        assert.equal(ui.button(), undefined)
    }
    ui.state.session.appSession = true
    ui.renderDetails(standby)
    assert.equal(ui.button().disabled, false)
    ui.state.session.remote = true
    ui.state.session.lanStatus = false
    ui.renderDetails(standby)
    assert.equal(ui.button(), undefined)
    ui.state.session.lanStatus = true
    ui.renderDetails(standby)
    assert.equal(ui.button().disabled, false)
})

test('one click wakes once, including during a poll, then forces a fresh reading and shows the verified result', async () => {
    const ui = wakeFixture()
    const wake = Promise.withResolvers()
    const requests = []
    ui.context.jsonRequest = async (path, options) => {
        requests.push(path)
        if (path === '/api/devices/control') {
            assert.equal(options.method, 'POST')
            assert.deepEqual(JSON.parse(options.body), {
                deviceId: standby.id, action: 'wake', sessionStamp: stamp, operationId: 'mock-operation',
            })
            return wake.promise
        }
        return { sessionStamp: stamp, devices: [gateway, sample('ps5', '开机', { reachable: true })] }
    }
    const original = ui.button()
    original.dispatchEvent(new Event('click'))
    ui.renderDeviceSnapshot({ devices: [gateway, { ...standby }] })
    assert.equal(ui.button().disabled, true)
    original.dispatchEvent(new Event('click'))
    assert.deepEqual(requests, ['/api/devices/control'])
    wake.resolve({ status: 'updated', message: '已检测到主机启动。' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(requests, ['/api/devices/control', '/api/devices?refresh=1'])
    assert.match(ui.row().text, /开机.*已检测到主机启动/)
    assert.equal(ui.button(), undefined)
    ui.renderDeviceSnapshot({ devices: [gateway, standby] })
    assert.equal(ui.button().disabled, false)
    assert.doesNotMatch(ui.row().text, /已检测到主机启动/)
})

test('wake never claims success for uncertain, rejected or interrupted requests', async () => {
    for (const status of ['unconfirmed', 'offline', 'busy', 'unavailable', 'permission_denied', 'unpaired', 'interrupted']) {
        const ui = wakeFixture()
        const message = '无法确认主机是否启动。'
        ui.context.jsonRequest = async path => {
            if (path !== '/api/devices/control') return { ...ui.state.snapshot, sessionStamp: stamp }
            if (status === 'interrupted') throw new Error(message)
            return { status, message }
        }
        await ui.wakePs5(standby.id)
        assert.match(ui.row().text, /无法确认主机是否启动/)
        assert.doesNotMatch(ui.row().text, /已开机|唤醒成功/)
        assert.match(ui.row().children.at(-1).className, /unconfirmed/)
        if (['unpaired', 'permission_denied'].includes(status)) assert.equal(ui.button(), undefined)
        else assert.equal(ui.button().disabled, false)
    }
})

test('revocation, switching member or leaving a dialog ignores a late wake response', async () => {
    for (const change of ['closed', 'other', 'member', 'reopened', 'revoked', 'denied']) {
        const ui = wakeFixture()
        const wake = Promise.withResolvers()
        const requests = []
        ui.context.jsonRequest = path => { requests.push(path); return wake.promise }
        const request = ui.wakePs5(standby.id)
        if (change === 'closed') ui.detailDialog.close()
        if (change === 'member') ui.state.session.sessionStamp = 'other'
        if (change === 'other') {
            ui.state.detailId = gateway.id
            ui.renderDetails(gateway)
        }
        if (change === 'reopened') {
            ui.context.controlFeedback.clear()
            ui.renderDetails(standby)
        }
        if (change === 'revoked') {
            ui.renderDeviceSnapshot({ devices: [sample('ps5', '待机', { canWake: false })] })
            assert.equal(ui.button(), undefined)
        }
        if (change === 'denied') ui.resetDeviceView('权限已变化', 'denied')
        wake.resolve({ status: 'already', message: '主机已经开机。' })
        await request
        assert.doesNotMatch(ui.row().text, /主机已经开机/)
        assert.deepEqual(requests, ['/api/devices/control'])
    }
})

test('LAN cards present local evidence and independent sample times without HA or control claims', () => {
    const ui = fixture()
    for (const [device, value] of [
        [gateway, '1.3 ms'],
        [sample('uu', '热点可见', { reachable: true, signalPct: 0, detail: '无法确认加速是否开启。' }), '0%'],
        [sample('ps5', '未发现', { reachable: null, detail: '不能断定已关机。' }), '未发现'],
    ]) {
        const card = ui.createCard(device)
        assert.ok(card.text.includes(value))
        assert.match(card.text, /上次检测 \d\d:\d\d:\d\d/)
        assert.doesNotMatch(card.text, /可控制|已加速|已关机/)
        ui.renderDetails(device)
        assert.equal(ui.byId('detail-note').textContent, device.lanStatus.detail)
        assert.match(ui.byId('detail-model').textContent, /管家检测/)
        assert.ok(ui.byId('detail-entities').text.includes(value))
        assert.doesNotMatch(ui.byId('detail-entities').text, /Home Assistant/)
    }
})

test('a failed probe updates open details without dropping a concurrent HA change or keeping old latency', async () => {
    const ui = fixture()
    const old = ui.state.snapshot
    const slow = Promise.withResolvers()
    ui.context.jsonRequest = path => { assert.equal(path, '/api/devices?refresh=1'); return slow.promise }
    const request = ui.loadDevices(true)
    const renamed = { ...light, name: '新灯名' }
    ui.renderDeviceSnapshot(applyChanges(old, { epoch: old.epoch, previousRevision: 1, revision: 2, upserts: [renamed], removed: [] }))
    const failed = sample('gateway', '无响应', { reachable: false, detail: '未收到应答。' })
    slow.resolve({ ...old, sessionStamp: stamp, devices: [light, failed] })
    await request
    assert.equal(ui.detailDialog.open, true)
    assert.equal(ui.state.snapshot.revision, 2)
    assert.ok(ui.state.snapshot.devices.includes(renamed))
    assert.match(ui.byId('detail-entities').text, /无响应/)
    assert.doesNotMatch(ui.byId('detail-entities').text, /ms/)
    ui.resetDeviceView('HA 断开', 'offline')
    assert.equal(ui.state.snapshot.devices.length, 1)
    assert.ok(ui.state.snapshot.devices.includes(failed))
    ui.resetDeviceView('访问已撤销', 'denied')
    assert.equal(ui.state.snapshot, null)
    assert.equal(ui.detailDialog.open, false)
})

test('losing LAN access during a pending refresh hides local cards and ignores the late result', async () => {
    const ui = fixture()
    const old = ui.state.snapshot
    const slow = Promise.withResolvers()
    ui.context.jsonRequest = async path => path === '/api/session' ? { authenticated: true, sessionStamp: stamp } : slow.promise
    const request = ui.loadDevices()
    assert.equal(await ui.verifySession(), true)
    slow.resolve({ ...old, sessionStamp: stamp })
    await request
    assert.equal(ui.state.snapshot.devices.length, 1)
    assert.equal(ui.state.snapshot.devices[0], light)
    assert.equal(ui.detailDialog.open, false)
})

test('LAN readings keep refreshing with a live HA stream, but never from a hidden dashboard', () => {
    let tick, reads = 0
    const state = { session: { lanStatus: true }, snapshot: { devices: [light] } }
    const context = {
        state, window: { setInterval(fn) { tick = fn } }, liveDevices: () => true, loadDevices: () => reads++,
        pendingActions: [], document: { hidden: false }, eventSource: { readyState: 1 },
        memoryPanel: { hidden: true }, capabilityPanel: { hidden: true },
    }
    runInNewContext(section('window.setInterval(() => {\n    if (pendingActions', 'markNavigation()'), context)
    tick()
    assert.equal(reads, 1)
    context.document.hidden = true
    tick()
    assert.equal(reads, 1)
    context.document.hidden = false
    state.session.lanStatus = false
    tick()
    assert.equal(reads, 1)
})
