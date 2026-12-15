import assert from 'node:assert/strict'
import test from 'node:test'
import { createLocalUtilityTools } from './local-utilities.mjs'

async function call(name, args) {
    const calls = []
    const tools = createLocalUtilityTools({ recordTool: action => calls.push(action) })
    const tool = tools.find(item => item.name === name)
    const output = await tool.execute('test', args)
    assert.deepEqual(calls, [name])
    return JSON.parse(output.content[0].text)
}

test('clock uses Beijing time by default and handles date boundaries and local lunar dates', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-02-16T16:00:01Z') })
    const home = await call('get_current_time')
    assert.equal(home.status, 'ok')
    assert.equal(home.timezone, 'Asia/Shanghai')
    assert.equal(home.date, '2026-02-17')
    assert.equal(home.time, '00:00:01')
    assert.equal(home.weekday, '星期二')
    assert.match(home.lunarDate, /正月初一/)
    const london = await call('get_current_time', { timezone: 'Europe/London' })
    assert.equal(london.time, '16:00:01')
    assert.equal(london.date, '2026-02-16')
    assert.equal(london.weekday, '星期一')
    t.mock.timers.setTime(Date.parse('2026-07-01T16:00:01Z'))
    assert.equal((await call('get_current_time', { timezone: 'Europe/London' })).time, '17:00:01')
})

test('clock rejects unknown timezones without falling back to server time', async () => {
    for (const timezone of ['Invalid/Zone', ' ', null, 123, {}]) {
        assert.equal((await call('get_current_time', { timezone })).status, 'invalid_timezone')
    }
})

test('calculator honors precedence and signs, keeping decimal and integer arithmetic exact', async () => {
    for (const [expression, result] of [
        ['12 - 8 / 2 * 2 + 1', '5'],
        ['－（２．５ ＋ .5）× 3 ÷ -2', '4.5'],
        ['0.1 + 0.2', '0.3'],
        ['(1 / 3) * 3', '1'],
        ['1 / 1000000000000000', '0.000000000000001'],
        ['9007199254740992 + 1', '9007199254740993'],
        ['-0', '0'],
    ]) {
        assert.deepEqual(await call('calculate', { expression }), { status: 'ok', result, approximate: false })
    }
    assert.deepEqual(await call('calculate', { expression: '-2/3' }), {
        status: 'ok', result: '-0.666666666667', approximate: true,
    })
})

test('calculator rejects zero divisors, malformed input, scripts and excessive length', async () => {
    const division = await call('calculate', { expression: '4 / (0.1 + 0.2 - 0.3)' })
    assert.equal(division.status, 'invalid_expression')
    assert.match(division.message, /除数不能为零/)
    for (const expression of [
        '', ' ', '1 2', '3..1', '2(3)', '(2+', '2)', '()', '1+2*', '2**3', '2²', '1e3',
        'process.env', '1; 2', '2'.repeat(161), 13, ['1'], undefined,
    ]) {
        assert.equal((await call('calculate', { expression })).status, 'invalid_expression')
    }
})
