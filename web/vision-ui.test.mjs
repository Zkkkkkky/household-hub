import assert from 'node:assert/strict'
import test from 'node:test'
import { createVision } from './public/vision.js'

class Control extends EventTarget {
    value = ''
    options = []
    replaceChildren(...options) {
        this.options = options
        this.value = options[0]?.value || ''
    }
    get selectedOptions() { return this.options.filter(option => option.value === this.value) }
    setAttribute(key, value) { this[key] = value }
    click() { this.dispatchEvent(new Event('click')) }
}

const camera = { id: 'camera.test', domain: 'camera', name: '默认', state: 'idle', visionCamera: true }
const room = { room: '客厅', name: '测试机', entities: [camera] }

function fixture(t) {
    globalThis.Option = class {
        constructor(textContent, value) { Object.assign(this, { textContent, value }) }
    }
    t.after(() => { delete globalThis.Option })
    const nodes = new Map()
    function byId(id) {
        assert.ok(['vision-bar', 'vision-source', 'vision-share', 'vision-hint'].includes(id), id)
        if (!nodes.has(id)) nodes.set(id, new Control())
        return nodes.get(id)
    }
    const call = { ready: true }
    const shareCamera = t.mock.fn(entityId => {
        if (entityId) Object.assign(call, { state: 'starting', entityId })
        else call.state = 'stopping'
        render()
    })
    const options = { devices: [room], sessionStamp: 'test-session', omni: { vision: call, shareCamera } }
    const render = () => vision.render(options)
    const vision = createVision({
        byId, onChange: render,
        isAvailable: entity => !['unavailable', 'unknown'].includes(entity.state),
        cameraProfileLabel: entity => entity.name,
    })
    render()
    return {
        render, options, vision, call, shareCamera,
        bar: byId('vision-bar'), share: byId('vision-share'),
        source: byId('vision-source'), hint: byId('vision-hint'),
    }
}

test('camera controls only appear in a call and never start sharing automatically', t => {
    const ui = fixture(t)
    ui.options.omni.vision = null
    ui.render()
    assert.equal(ui.bar.hidden, true)
    assert.equal(ui.source.options.length, 0)
    ui.share.click()
    ui.options.omni.vision = ui.call
    ui.call.ready = false
    ui.render()
    assert.equal(ui.bar.hidden, false)
    assert.equal(ui.share.disabled, true)
    ui.call.ready = true
    ui.render()
    assert.equal(ui.share.disabled, false)
    assert.match(ui.hint.textContent, /5 分钟.*每说完一句发一帧给百炼.*只回答画面问题/)
    assert.equal(ui.shareCamera.mock.callCount(), 0)
})

test('only eligible cameras appear, without silently switching after refresh or sharing a choice across logins', t => {
    const ui = fixture(t)
    ui.options.devices = [{ ...room, entities: [
        { ...camera, state: 'off' }, { ...camera, state: 'unavailable' },
        { ...camera, visionCamera: undefined }, { ...camera, domain: 'sensor' },
    ] }]
    ui.render()
    assert.equal(ui.bar.hidden, true)
    ui.share.click()
    const second = { ...room, name: '其他', entities: [{ ...camera, id: 'camera.other' }] }
    ui.options.devices = [second]
    ui.render()
    assert.equal(ui.source.value, '')
    assert.equal(ui.share.disabled, true)
    ui.source.value = 'camera.other'
    ui.source.dispatchEvent(new Event('change'))
    ui.options.devices = [room, second]
    ui.render()
    assert.equal(ui.source.value, 'camera.other')
    assert.equal(ui.share.disabled, false)
    ui.options.sessionStamp = null
    ui.render()
    assert.equal(ui.bar.hidden, true)
    ui.options.sessionStamp = 'another-session'
    ui.render()
    assert.equal(ui.source.value, '')
    assert.equal(ui.share.disabled, true)
    assert.equal(ui.shareCamera.mock.callCount(), 0)
})

test('a selected stream locks the source until stopping is acknowledged, mute never resumes it', t => {
    const ui = fixture(t)
    assert.equal(ui.source.title, '客厅 · 测试机 · 默认')
    ui.share.click()
    assert.match(ui.hint.textContent, /等画面就绪/)
    assert.equal(ui.source.disabled, true)
    assert.equal(ui.share.textContent, '停止共享')
    ui.call.state = 'active'
    ui.render()
    assert.match(ui.hint.textContent, /画面已就绪.*每说完一句发一帧.*不控制设备/)
    ui.share.click()
    assert.equal(ui.share.disabled, true)
    assert.equal(ui.source.disabled, true)
    Object.assign(ui.call, { state: 'off', entityId: null, muted: true })
    ui.render()
    assert.equal(ui.source.disabled, false)
    assert.equal(ui.share.disabled, true)
    ui.share.click()
    ui.call.muted = false
    ui.render()
    assert.equal(ui.share.disabled, false)
    assert.deepEqual(ui.shareCamera.mock.calls.map(call => call.arguments[0]), [camera.id, null])
})

test('leaving the page, losing permission or changing sessions stops the stream once', t => {
    for (const reason of ['page', 'permission', 'session']) {
        const ui = fixture(t)
        ui.share.click()
        if (reason === 'page') ui.vision.cancel()
        if (reason === 'permission') ui.options.devices = []
        if (reason === 'session') ui.options.sessionStamp = null
        ui.render()
        ui.vision.cancel()
        assert.deepEqual(ui.shareCamera.mock.calls.map(call => call.arguments[0]), [camera.id, null])
        assert.equal(ui.bar.hidden, reason !== 'page')
    }
})
