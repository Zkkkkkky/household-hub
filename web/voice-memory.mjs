import { declinesMemory, extractMemories, forgetRequest, isSensitiveMemory, summarizeTurns } from './memory-extractor.mjs'

function publicFact({ key, value, scope, category, expiresAt }) {
    return { key, value, scope, category, expiresAt }
}

// A call is shared-only unless the authenticated member opted in twice.
// Only the verified member object can access the unified transcript. No
// browser-provided owner, partial ASR result or raw audio enters this bridge.
export function createVoiceMemory({ manager, member, active = () => true, onHistoryChanged = () => {} }) {
    const personal = Boolean(member?.preferences().voiceMemory)
    const revision = () => personal ? member.contextState().revision : manager.sharedRevision()
    let initialRevision = revision()
    let finished = false
    let checkedVersion
    let checkAt = 0
    function valid(force = false) {
        if (finished || !active()) {
            finished = true
            return false
        }
        // Audio frames should not query SQLite. Recheck on invalidation or expiry
        // and periodically to notice changes from outside this process.
        const now = Date.now()
        if (force || checkedVersion !== manager.voiceVersion() || now >= checkAt) {
            try {
                if ((personal && !member.preferences().voiceMemory) || revision() !== initialRevision) finished = true
                checkedVersion = manager.voiceVersion()
                checkAt = Math.min(now + 1000, manager.nextExpiry())
            } catch { finished = true }
        }
        return !finished
    }
    const referenced = new Set()
    const recalledIds = new Set()
    const toolIds = new Set()
    let context = ''
    const bridge = {
        valid,
        get context() { return valid() ? context : '' },
        recall(filters = {}) {
            if (!valid() || (!personal && filters.scope === 'personal')) return { status: 'unavailable', memories: [] }
            const rows = personal ? member.recall(filters) : manager.recallShared(filters)
            const result = rows.slice(0, 10)
            for (const row of result) {
                referenced.add(row.id)
                if (row.scope === 'personal') recalledIds.add(row.id)
            }
            return { status: 'ok', memories: result.map(publicFact) }
        },
    }
    if (!valid()) return bridge
    if (!personal) {
        context = manager.sharedVoiceContext()
        return bridge
    }

    context = member.voiceContext('')

    function notifyHistory() {
        try { onHistoryChanged() }
        catch { /* The transaction is durable even if a dashboard disconnects. */ }
    }

    const automatic = member.preferences().autoRemember
    const facts = new Map()
    const subjects = new Set()
    const explicit = new Set()

    bridge.history = text => {
        if (!valid(true)) return { turns: [], summary: '' }
        toolIds.clear()
        recalledIds.clear()
        const prior = member.voiceHistory(text.length)
        context = member.context(text, recalledIds)
        return prior
    }

    bridge.remember = (transcript, input) => {
        if (!valid() || isSensitiveMemory(transcript)) return { status: 'rejected' }
        let row
        try {
            row = member.remember(transcript, input, 'voice')
        } catch (error) {
            if (error.status === 409) return { status: 'rejected', message: error.message }
            throw error
        }
        // The member may explicitly correct a previously saved fact in this call.
        initialRevision = revision()
        explicit.add(row.key)
        facts.delete(row.key)
        referenced.add(row.id)
        toolIds.add(row.id)
        context = member.voiceContext(row.key)
        return { status: 'saved', memory: publicFact(row) }
    }

    bridge.capture = ({ role, text }, originIds = []) => {
        if (role !== 'user' || !automatic || !valid() || !member.preferences().autoRemember ||
            typeof text !== 'string' || !text.trim() || text.length > 500 || isSensitiveMemory(text)) return
        // Keep only a bounded set of proposed facts and closed-vocabulary topics in RAM.
        const topic = summarizeTurns([{ role, content: text }])
        if (topic) {
            subjects.add(topic)
            if (subjects.size > 4) subjects.delete(subjects.values().next().value)
        }
        for (const fact of extractMemories(text)) {
            if (explicit.has(fact.key)) continue
            const previous = facts.get(fact.key)
            facts.set(fact.key, { ...fact, originIds: [...(previous?.originIds || []), ...originIds] })
            if (facts.size > 12) facts.delete(facts.keys().next().value)
        }
    }
    bridge.appendExchange = (text, answer) => {
        if (!valid(true) || !text?.trim() || !answer?.trim() || isSensitiveMemory(text) ||
            isSensitiveMemory(answer) || declinesMemory(text) || forgetRequest(text)) return false
        const ids = member.appendVoice(text, answer, toolIds, recalledIds)
        toolIds.clear()
        recalledIds.clear()
        notifyHistory()
        try { bridge.capture({ role: 'user', text }, ids) }
        catch { console.warn('通话文字已保存，本轮未完成自动记忆。') }
        return true
    }

    function clearPending() {
        facts.clear()
        subjects.clear()
        referenced.clear()
        recalledIds.clear()
        toolIds.clear()
        explicit.clear()
    }

    bridge.forget = text => {
        if (!forgetRequest(text) || !valid(true)) return null
        // Include facts spoken earlier in this call in the same deletion,
        // and never re-save them when the caller hangs up.
        if (facts.size) member.finishVoice([...facts.values()], '', referenced)
        clearPending()
        const result = member.forget(text)
        initialRevision = revision()
        context = member.voiceContext('')
        if (result?.historyChanged) notifyHistory()
        return result
    }

    bridge.finish = () => {
        try {
            if (automatic && valid(true) && member.preferences().autoRemember) {
                member.finishVoice([...facts.values()], [...subjects].join('').slice(0, 350), referenced)
            }
        } finally {
            finished = true
            clearPending()
        }
    }
    return bridge
}
