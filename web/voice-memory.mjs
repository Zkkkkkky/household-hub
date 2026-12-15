import { extractMemories, isSensitiveMemory, summarizeTurns } from './memory-extractor.mjs'

function publicFact({ key, value, scope, category, expiresAt }) {
    return { key, value, scope, category, expiresAt }
}

// A call is shared-only unless the authenticated member opted in twice.
// Never send chat transcripts, internal IDs, candidate facts or device state.
export function createVoiceMemory({ manager, member, history = [], active = () => true }) {
    const personal = Boolean(member?.preferences().voiceMemory)
    const revision = () => personal ? member.contextState().revision : manager.sharedRevision()
    let initialRevision = revision()
    let finished = false
    let checkedVersion
    let checkAt = 0
    function valid() {
        if (finished || !active()) {
            finished = true
            return false
        }
        // Audio frames should not query SQLite. Recheck on invalidation or expiry
        // and periodically to notice changes from outside this process.
        const now = Date.now()
        if (checkedVersion !== manager.voiceVersion() || now >= checkAt) {
            try {
                if ((personal && !member.preferences().voiceMemory) || revision() !== initialRevision) finished = true
                checkedVersion = manager.voiceVersion()
                checkAt = Math.min(now + 1000, manager.nextExpiry())
            } catch { finished = true }
        }
        return !finished
    }
    const referenced = new Set()
    let context = ''
    const bridge = {
        valid,
        get context() { return valid() ? context : '' },
        recall(filters = {}) {
            if (!valid() || (!personal && filters.scope === 'personal')) return { status: 'unavailable', memories: [] }
            const rows = personal ? member.recall(filters) : manager.recallShared(filters)
            const result = rows.slice(0, 10)
            for (const row of result) referenced.add(row.id)
            return { status: 'ok', memories: result.map(publicFact) }
        },
    }
    if (!valid()) return bridge
    if (!personal) {
        context = manager.sharedVoiceContext()
        return bridge
    }

    const floor = member.contextState().floor
    const topics = summarizeTurns(history.filter(turn => turn.id > floor).slice(-6))
    const buildContext = () => [
        topics && '近期文字对话的话题（仅作参考）' + topics,
        member.voiceContext(topics),
    ].filter(Boolean).join('\n')
    context = buildContext()

    const automatic = member.preferences().autoRemember
    const facts = new Map()
    const subjects = new Set()
    const explicit = new Set()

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
        context = buildContext()
        return { status: 'saved', memory: publicFact(row) }
    }

    bridge.capture = ({ role, text }) => {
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
            facts.set(fact.key, fact)
            if (facts.size > 12) facts.delete(facts.keys().next().value)
        }
    }
    bridge.finish = () => {
        try {
            if (automatic && valid() && member.preferences().autoRemember) {
                member.finishVoice([...facts.values()], [...subjects].join('').slice(0, 350), referenced)
            }
        } finally {
            finished = true
            facts.clear()
            subjects.clear()
            referenced.clear()
            explicit.clear()
        }
    }
    return bridge
}
