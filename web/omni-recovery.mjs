import { randomBytes } from 'node:crypto'

// A configuration request is not evidence of supported idle duration, correct
// billing or context continuity. The real provider always uses fresh dialing.
export function recoveryPolicy(env) {
    const seconds = Number(env.HOUSEHOLD_OMNI_HOLD_SECONDS)
    return { holdRequested: Number.isFinite(seconds) && seconds > 0, holdSeconds: 0 }
}

// Isolated protocol trial. No HTTP route, production model socket or reusable
// login grant feeds into this experiment. The simulated transport must stop
// sending, discard pending output and return a fresh turn on successful attach.
export function createRecoveryTrial({ seconds, now = Date.now }) {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60) throw new RangeError('Invalid hold duration')
    const pending = new WeakMap()
    const totals = { offered: 0, resumed: 0, released: 0, idleMs: 0 }

    function eligible(session, call) {
        return session && !session.ended && session.owner && session.sessionStamp &&
            session.site && !session.site.remote && session.permissionVersion != null &&
            call && !call.personal && !call.sentImage && call.open &&
            Number.isFinite(session.mustEndAt) && Number.isFinite(call.startedAt) &&
            now() < session.mustEndAt && now() < call.startedAt + 30 * 60_000
    }

    function remove(session, entry) {
        clearTimeout(entry.timer)
        pending.delete(session)
        totals.idleMs += Math.max(0, now() - entry.since)
    }

    function release(session) {
        const entry = pending.get(session)
        if (!entry) return
        remove(session, entry)
        totals.released++
        entry.call.close()
    }

    function interrupt(session, call) {
        if (pending.has(session)) return null
        call.cancelTurn()
        call.stopSharing()
        if (!eligible(session, call) || !call.detach()) {
            call.close()
            return null
        }
        const since = now()
        const until = Math.min(since + seconds * 1000, session.mustEndAt, call.startedAt + 30 * 60_000)
        const entry = {
            call, since, until, ticket: 'household-resume.' + randomBytes(32).toString('base64url'),
            login: session.sessionStamp, owner: session.owner, site: session.site, version: session.permissionVersion,
        }
        entry.timer = setTimeout(() => {
            if (pending.get(session) === entry) release(session)
        }, until - since)
        entry.timer.unref?.()
        pending.set(session, entry)
        totals.offered++
        return entry.ticket
    }

    function resume(session, ticket, client) {
        const entry = pending.get(session)
        if (!entry || entry.ticket !== ticket) return false
        if (!eligible(session, entry.call) || now() >= entry.until || entry.login !== session.sessionStamp ||
            entry.site !== session.site || entry.owner !== session.owner || entry.version !== session.permissionVersion) {
            release(session)
            return false
        }
        // Consume before attach so even synchronous re-entry cannot take over.
        remove(session, entry)
        try {
            if (entry.call.attach(client) === true) {
                totals.resumed++
                return true
            }
        } catch { /* A failed attachment must never be retried on this ticket. */ }
        totals.released++
        entry.call.close()
        return false
    }

    return { interrupt, resume, release, report: () => ({ ...totals, cost: null }) }
}
