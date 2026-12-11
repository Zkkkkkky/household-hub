import assert from 'node:assert/strict'
import test from 'node:test'
import { diagnoseHumidityOutcome, humidityFailure, humidityRecoveryReport } from './humidity-recovery.mjs'

test('an unresolved readback triggers log diagnosis for the same device', async () => {
    const target = { name: '除湿机' }
    const signal = new AbortController().signal
    const outcome = { status: 'submitted', targetHumidity: 55, observedHumidity: 51 }
    const investigated = await diagnoseHumidityOutcome(outcome, target, async (device, options) => {
        assert.equal(device, target)
        assert.equal(options.signal, signal)
        return { homeAssistantLog: { status: 'ok', entries: [{ scope: 'integration', category: 'connection_error' }] } }
    }, { signal })

    const report = humidityRecoveryReport(investigated).join('\n')
    assert.match(report, /回读的目标湿度为 51%/)
    assert.match(report, /连接错误/)
    assert.match(report, /尚无法确认这些记录是否对应本次设置/)
})

test('a matching readback and a known permission failure skip log lookup', async () => {
    const unknown = { status: 'outcome_unknown', targetHumidity: 55, observedHumidity: 55 }
    const denied = { targetHumidity: 55, ...humidityFailure({ status: 403, homeAssistantStatus: 403, observedHumidity: 51 }) }
    for (const outcome of [unknown, denied]) {
        const investigated = await diagnoseHumidityOutcome(outcome, {}, () => assert.fail('unexpected log lookup'))
        assert.equal(investigated, outcome)
    }
    assert.match(humidityRecoveryReport(denied).join('\n'), /HTTP 403.*\n.*51%/)
    assert.match(humidityRecoveryReport(unknown).join('\n'), /是否执行尚未确认.*\n.*55%/)
})

test('a log access failure preserves the previous readback evidence', async () => {
    const outcome = { status: 'outcome_unknown', targetHumidity: 55, observedHumidity: null }
    const investigated = await diagnoseHumidityOutcome(outcome, {}, async () => {
        throw Object.assign(new Error('credentials must stay local'), { status: 401 })
    })

    assert.deepEqual(humidityRecoveryReport(investigated), [
        '设置请求是否执行尚未确认。',
        '尝试回读同一台设备，未取得有效的目标湿度。',
        '当前会话无权读取 Home Assistant 系统日志。',
    ])
})
