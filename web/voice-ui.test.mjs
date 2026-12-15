import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createVoice } from './public/voice.js'

class Element extends EventTarget {
    attributes = new Map()
    setAttribute(key, value) { this.attributes.set(key, value) }
    getAttribute(key) { return this.attributes.get(key) }
    getClientRects() { return [{}] }
    click() { this.dispatchEvent(new Event('click')) }
    append(button) { this.button = button }
}

function fixture(t) {
    const nodes = new Map()
    function byId(id) {
        if (!nodes.has(id)) nodes.set(id, new Element())
        return nodes.get(id)
    }
    const input = byId('message')
    input.value = '已有草稿'
    const permission = Promise.withResolvers()
    const close = t.mock.fn(async () => {})
    const voices = [
        { lang: 'zh-CN', localService: false },
        { lang: 'en-US', localService: true },
    ]
    const synth = { getVoices: () => voices, speak: t.mock.fn(), cancel: t.mock.fn() }
    const globals = {
        window: { isSecureContext: true, AudioWorkletNode: class {}, OfflineAudioContext: class {}, speechSynthesis: synth },
        document: { hidden: false, createElement: () => new Element() },
        navigator: { mediaDevices: { getUserMedia: () => permission.promise } },
        AudioContext: class {
            audioWorklet = { async addModule() {} }
            async resume() {}
            close = close
        },
        SpeechSynthesisUtterance: class {
            constructor(text) { this.text = text }
        },
    }
    for (const [name, value] of Object.entries(globals)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, name)
        Object.defineProperty(globalThis, name, { value, configurable: true })
        t.after(() => {
            if (previous) Object.defineProperty(globalThis, name, previous)
            else delete globalThis[name]
        })
    }
    const jsonRequest = t.mock.fn()
    const voice = createVoice({ byId, jsonRequest, lineIcon: () => new Element(), renderSession: () => voice.render(true, true) })
    voice.render(true, true)
    t.after(() => voice.stop())
    const item = { querySelector: () => byId('role') }
    return {
        voice, input, permission, close, synth, voices, jsonRequest, item,
        mic: byId('voice-mic'), cancel: byId('voice-cancel'), auto: byId('voice-auto'), status: byId('voice-status'),
    }
}

test('cancelling while microphone permission is pending releases late tracks without uploading', async (t) => {
    const ui = fixture(t)
    ui.mic.click()
    assert.ok(ui.voice.busy && ui.input.readOnly)
    ui.cancel.click()
    assert.equal(ui.close.mock.callCount(), 1)
    const stop = t.mock.fn()
    ui.permission.resolve({ getTracks: () => [{ stop }] })
    await setImmediate()
    assert.equal(stop.mock.callCount(), 1)
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
    assert.ok(!ui.voice.busy && !ui.input.readOnly)
    assert.equal(ui.input.value, '已有草稿')
})

test('denied permission leaves the draft editable and offers a retry', async (t) => {
    const ui = fixture(t)
    ui.mic.click()
    ui.permission.reject(new DOMException('denied', 'NotAllowedError'))
    await setImmediate()
    assert.match(ui.status.textContent, /权限被拒绝/)
    assert.equal(ui.input.value, '已有草稿')
    assert.ok(!ui.voice.busy && !ui.input.readOnly && !ui.mic.disabled)
    assert.equal(ui.close.mock.callCount(), 1)
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
})

test('reading never falls back to remote Chinese or local non-Chinese voices', (t) => {
    const ui = fixture(t)
    ui.auto.click()
    ui.voice.addReply(ui.item, '你好', true)
    ui.item.querySelector('.chat-role').button.click()
    assert.match(ui.status.textContent, /本地中文/)
    assert.equal(ui.synth.speak.mock.callCount(), 0)
})

test('auto reading skips history and speaks only fresh answers with a local Chinese voice', (t) => {
    const ui = fixture(t)
    const local = { lang: 'zh-CN', localService: true }
    ui.voices.push(local)
    ui.auto.click()
    ui.voice.addReply(ui.item, '上次的回复')
    assert.equal(ui.synth.speak.mock.callCount(), 0)
    ui.voice.addReply(ui.item, '新的回复', true)
    assert.equal(ui.synth.speak.mock.callCount(), 1)
    const [utterance] = ui.synth.speak.mock.calls[0].arguments
    assert.equal(utterance.voice, local)
    assert.equal(utterance.text, '新的回复')
    ui.auto.click()
    assert.equal(ui.synth.cancel.mock.callCount(), 1)
})
