import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createVoiceInput } from './voice.mjs'

const pcm = Buffer.alloc(8000, 1)
const maxBytes = 30 * 16000 * 2

function recording(chunks = [pcm], headers = {}) {
    const request = Readable.from(chunks)
    request.headers = { 'content-type': 'audio/pcm;rate=16000;channels=1', ...headers }
    return request
}

function fixture(t, decode = async () => ({ text: '  主卧湿度多少？ ', event: '<|Speech|>' })) {
    const directory = mkdtempSync(join(tmpdir(), 'household-voice-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const engine = {
        createStream: () => ({ acceptWaveform: t.mock.fn() }),
        decodeAsync: t.mock.fn(decode),
    }
    const load = t.mock.fn(async () => engine)
    const voice = createVoiceInput({ directory, load })
    writeFileSync(join(directory, 'model.int8.onnx'), '')
    return { voice, load, engine, installTokens: () => writeFileSync(join(directory, 'tokens.txt'), '') }
}

test('voice input detects both files, loads lazily and decodes separate streams of signed PCM', async (t) => {
    const { voice, load, engine, installTokens } = fixture(t)
    assert.equal(voice.configured(), false)
    await assert.rejects(voice.transcribe(recording()), { status: 503 })
    installTokens()
    assert.equal(voice.configured(), true)
    assert.equal(load.mock.callCount(), 0)

    const bytes = Buffer.alloc(maxBytes, 1)
    bytes.writeInt16LE(-32768, 0)
    bytes.writeInt16LE(16384, 2)
    const result = await voice.transcribe(recording([bytes.subarray(0, 3), bytes.subarray(3)]))
    assert.deepEqual(result, { text: '主卧湿度多少？' })
    await voice.transcribe(recording())
    assert.equal(load.mock.callCount(), 1)
    const [first, second] = engine.decodeAsync.mock.calls.map((call) => call.arguments[0])
    assert.notEqual(first, second)
    const [{ sampleRate, samples }] = first.acceptWaveform.mock.calls[0].arguments
    assert.equal(sampleRate, 16000)
    assert.ok(samples instanceof Float32Array)
    assert.equal(samples.length, 30 * sampleRate)
    assert.deepEqual([...samples.subarray(0, 2)], [-1, 0.5])
})

test('invalid formats, short, odd, oversized and silent recordings never load the model', async (t) => {
    const { voice, load, installTokens } = fixture(t)
    installTokens()
    for (const [request, status] of [
        [recording([pcm], { 'content-type': 'audio/webm' }), 415],
        [recording([pcm.subarray(0, 1000)]), 400],
        [recording([pcm, Buffer.alloc(1)]), 400],
        [recording([pcm], { 'content-length': String(maxBytes + 2) }), 413],
        [recording([Buffer.alloc(maxBytes), pcm]), 413],
        [recording([Buffer.alloc(pcm.length)]), 422],
    ]) {
        await assert.rejects(voice.transcribe(request), { status })
    }
    assert.equal(load.mock.callCount(), 0)
})

test('empty, punctuation-only and non-speech model results do not become instructions', async (t) => {
    const results = [{ text: ' ' }, { text: '…？' }, { text: '开灯', event: '<|Music|>' }]
    const { voice, installTokens } = fixture(t, async () => results.shift())
    installTokens()
    for (let i = 0; i < 3; i++) await assert.rejects(voice.transcribe(recording()), { status: 422 })
})

test('voice input rejects overlapping decodes, hides engine errors and recovers', { timeout: 5000 }, async (t) => {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const { voice, engine, installTokens } = fixture(t, async () => {
        entered.resolve()
        await release.promise
        throw new Error('private engine details')
    })
    installTokens()
    const first = voice.transcribe(recording())
    await entered.promise
    await assert.rejects(voice.transcribe(recording()), { status: 429 })
    release.resolve()
    await assert.rejects(first, (error) => {
        assert.equal(error.status, 503)
        assert.doesNotMatch(error.message, /private engine details/)
        return true
    })
    engine.decodeAsync.mock.mockImplementation(async () => ({ text: '你好' }))
    assert.deepEqual(await voice.transcribe(recording()), { text: '你好' })
})
