import assert from 'node:assert/strict'
import test from 'node:test'
import { cameraIntent, cameraRequest, inspectCamera } from './camera-inspection.mjs'

test('only camera requests can reach a snapshot, with model selection for indirect wording', () => {
    for (const message of ['请描述摄像头当前画面。', '帮我看下客厅摄像头', '小满，看看家里', '看看客厅有没有人？',
        '能不能帮我看看摄像头', '请用摄像头看一眼小猫', '看看监控画面，猫在干嘛？', '镜头里有什么？']) {
        assert.equal(cameraIntent(message), 'direct', message)
    }
    assert.equal(cameraIntent('帮我看看猫在干嘛'), 'possible')
    for (const message of ['请看一下天气', '你帮我看看客厅的温度', '你能直接看摄像头画面吗？',
        '有没有办法让智能管家可以直接看摄像头画面', '为什么查看摄像头还有个显式的操作？',
        '别看客厅', '不用看摄像头', '看看摄像头在线吗', '摄像头正常吗', '请教我查看摄像头',
        '如果我说看看客厅，你会怎么回答', '翻译“帮我看看家里”', '每天看看摄像头', '提醒我看看摄像头',
        '帮我打开灯', '查看摄像头录像', '我没让你看摄像头', '看看摄像头开着吗', '描述电影画面', '我买了摄像头']) {
        assert.equal(cameraIntent(message), null, message)
    }
})

function fixture(t) {
    const context = {}
    const devices = ['客厅', '阳台'].map((room, i) => ({
        room, name: room + '摄像头',
        entities: [{ id: 'camera.test' + i, domain: 'camera', visionCamera: true, state: 'idle' }],
    }))
    let closed = false
    const frames = t.mock.fn(async function* () {
        try { yield 'frame' } finally { closed = true }
        assert.fail('unexpected second frame')
    })
    const ask = t.mock.fn(async () => {
        assert.equal(closed, true)
        return '观察结果'
    })
    const options = { frames, ask, snapshot: { devices }, signal: new AbortController().signal }
    const send = message => inspectCamera(context, cameraRequest(context, message), options)
    return { send, frames, ask, context, devices }
}

test('a scoped clarification sends the original question and one fresh frame, releasing HA first', async t => {
    const { send, frames, ask, context } = fixture(t)
    const original = '帮我看看摄像头，猫在哪？'
    assert.match((await send(original)).answer, /客厅.*阳台/)
    assert.equal(frames.mock.callCount(), 0)
    assert.equal(cameraRequest({}, '客厅'), null)
    assert.deepEqual(await send('看看客厅的'), { answer: '观察结果', label: '客厅摄像头' })
    assert.deepEqual(frames.mock.calls.map(call => call.arguments[0]), ['camera.test0'])
    assert.deepEqual(ask.mock.calls[0].arguments.slice(0, 2), [original, 'frame'])
    assert.equal(cameraRequest(context, '客厅'), null)
})

test('clarification expires, is superseded by unrelated chat and rechecks camera permissions', async t => {
    const { send, frames, context, devices } = fixture(t)
    await send('帮我看看摄像头')
    context.pendingCamera.until = Date.now() - 1
    assert.equal(cameraRequest(context, '阳台'), null)
    await send('帮我看看摄像头')
    assert.equal(cameraRequest(context, '取消'), null)
    assert.equal(cameraRequest(context, '阳台'), null)
    await send('帮我看看摄像头')
    devices[1].entities[0].visionCamera = false
    assert.match((await send('阳台')).answer, /找不到/)
    assert.equal(frames.mock.callCount(), 0)
})
