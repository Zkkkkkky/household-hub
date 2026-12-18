import assert from 'node:assert/strict'
import test from 'node:test'
import { createRecoveryTrial, recoveryPolicy } from './omni-recovery.mjs'

function fixture(t) {
    let time = 10_000
    const session = { sessionStamp: 'first', owner: 'demo', site: { remote: false }, permissionVersion: 1, mustEndAt: 4_000_000 }
    const turn = new AbortController()
    const transport = {
        open: true, startedAt: 0, personal: false, sentImage: false, client: 'old', sharing: true,
        cancelTurn: () => turn.abort(),
        stopSharing() { this.sharing = false },
        detach() { this.client = null; return true },
        attach: t.mock.fn(function (client) { this.client = client; return true }),
        close: t.mock.fn(function () { this.client = null; this.open = false }),
    }
    const trial = createRecoveryTrial({ seconds: 60, now: () => time })
    t.after(() => trial.release(session))
    return { session, turn, transport, trial, advance: ms => { time += ms } }
}

test('real provider cannot be kept alive by an environment change', () => {
    for (const seconds of [undefined, '0', '60', '120', 'unknown']) {
        assert.equal(recoveryPolicy({ HOUSEHOLD_OMNI_HOLD_SECONDS: seconds }).holdSeconds, 0)
    }
    for (const seconds of [0, 61, 0.1, NaN]) assert.throws(() => createRecoveryTrial({ seconds }))
})

test('offline trial cancels the old turn, shares no image on return and allows a single explicit attachment', t => {
    const { session, turn, transport, trial, advance } = fixture(t)
    const ticket = trial.interrupt(session, transport)
    assert.match(ticket, /^household-resume\.[a-zA-Z0-9_-]{43}$/)
    assert.equal(transport.client, null)
    assert.equal(transport.sharing, false)
    assert.equal(turn.signal.aborted, true)
    advance(13_000)
    assert.equal(trial.resume({ ...session }, ticket, 'other'), false)
    assert.equal(trial.resume(session, 'household-voice.' + ticket.split('.')[1], 'other'), false)
    assert.equal(trial.resume(session, ticket, 'returned'), true)
    assert.equal(trial.resume(session, ticket, 'replay'), false)
    assert.equal(transport.client, 'returned')
    assert.equal(transport.sharing, false)
    assert.equal(transport.attach.mock.callCount(), 1)
    assert.deepEqual(trial.report(), { offered: 1, resumed: 1, released: 0, idleMs: 13_000, cost: null })
})

test('offline trial rejects privileged or visual calls, changed authorization, loss of provider and expiry', t => {
    for (const reason of ['remote', 'personal', 'sentImage', 'login', 'site', 'owner', 'permission', 'logout', 'idle', 'limit', 'provider', 'cancel']) {
        const { session, transport, trial, advance } = fixture(t)
        if (reason === 'remote') session.site.remote = true
        if (reason === 'personal') transport.personal = true
        if (reason === 'sentImage') transport.sentImage = true
        if (reason === 'limit') advance(30 * 60_000 - 11_000)
        const ticket = trial.interrupt(session, transport)
        if (['remote', 'personal', 'sentImage'].includes(reason)) assert.equal(ticket, null)
        if (reason === 'login') session.sessionStamp = 'other'
        if (reason === 'site') session.site = { remote: false }
        if (reason === 'owner') session.owner = 'other'
        if (reason === 'permission') session.permissionVersion++
        if (reason === 'logout') session.ended = true
        if (reason === 'idle') advance(60_000)
        if (reason === 'limit') advance(1000)
        if (reason === 'provider') transport.open = false
        if (reason === 'cancel') trial.release(session)
        assert.equal(trial.resume(session, ticket, 'other'), false, reason)
        assert.equal(transport.close.mock.callCount(), 1, reason)
        assert.equal(transport.attach.mock.callCount(), 0, reason)
    }
})
