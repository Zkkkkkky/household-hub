import assert from 'node:assert/strict'
import test from 'node:test'
import { createMemoryStore } from './memory-store.mjs'
import { computeNextCronRun, createScheduler, parseCronExpression } from './scheduler.mjs'

test('cron parser computes next Asia/Shanghai run time accurately', () => {
    const parsed = parseCronExpression('30 22 * * 1-5')
    assert.equal(parsed.minutes.has(30), true)
    assert.equal(parsed.hours.has(22), true)
    assert.equal(parsed.daysOfWeek.has(0), false)

    // 2026-12-12 is Saturday (14:00 UTC = 22:00 Asia/Shanghai). Next weekday 22:30 Asia/Shanghai is Monday 2026-12-14 22:30+08:00 = 14:30Z.
    const next = computeNextCronRun('30 22 * * 1-5', {
        from: new Date('2026-12-12T14:00:00.000Z'),
        timezone: 'Asia/Shanghai',
    })
    assert.equal(next, '2026-12-14T14:30:00.000Z')
    assert.throws(() => parseCronExpression('invalid cron'), /5 段格式/)
})

test('scheduler fires one-shot reminder once, advances cron, and creates action_confirm cards', async (t) => {
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())

    const reminders = []
    const pendingCards = []
    const scheduler = createScheduler({
        memoryStore: store,
        onReminder: (record) => reminders.push(record),
        onPendingAction: (record) => pendingCards.push(record),
        pollIntervalMs: 0,
    })

    const baseNow = new Date('2026-12-12T04:00:00.000Z')
    const onceTask = scheduler.createSchedule({
        title: '检查饮水机',
        taskType: 'reminder',
        scheduleKind: 'once',
        delayMinutes: 5,
        message: '记得看一眼飞利浦饮水机滤芯',
    }, baseNow)
    assert.equal(onceTask.enabled, true)

    const confirmTask = scheduler.createSchedule({
        title: '晚安关灯确认',
        taskType: 'action_confirm',
        scheduleKind: 'cron',
        scheduleExpr: '0 22 * * *',
        timezone: 'Asia/Shanghai',
        payload: {
            summary: '晚安确认：关闭客厅主灯',
            actions: [{ entityId: 'light.living_main', deviceName: '客厅主灯', room: '客厅', domain: 'light', service: 'turn_off', data: {} }],
        },
    }, baseNow)

    // Before due time nothing fires
    await scheduler.tick(new Date('2026-12-12T04:04:00.000Z'))
    assert.equal(reminders.length, 0)

    // At 04:06Z one-shot reminder fires and disables itself
    await scheduler.tick(new Date('2026-12-12T04:06:00.000Z'))
    assert.equal(reminders.length, 1)
    assert.equal(reminders[0].kind, 'reminder')
    assert.equal(store.getSchedule(onceTask.id).enabled, false)

    // Second tick must not double-fire
    await scheduler.tick(new Date('2026-12-12T04:07:00.000Z'))
    assert.equal(reminders.length, 1)

    // At 22:00 Asia/Shanghai (14:00Z), cron action_confirm fires and advances to next day
    await scheduler.tick(new Date('2026-12-12T14:00:00.000Z'))
    assert.equal(pendingCards.length, 1)
    assert.equal(pendingCards[0].riskLevel, 'scheduled')
    const updatedCron = store.getSchedule(confirmTask.id)
    assert.equal(updatedCron.enabled, true)
    assert.equal(updatedCron.nextRunAt, '2026-12-13T14:00:00.000Z')

    // Toggle and delete work cleanly
    scheduler.toggleSchedule(confirmTask.id, false)
    assert.equal(store.getSchedule(confirmTask.id).enabled, false)
    assert.equal(scheduler.deleteSchedule(confirmTask.id), true)
})
