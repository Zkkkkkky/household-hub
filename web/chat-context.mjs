import { declinesMemory, forgetRequest, isSensitiveMemory } from './memory-extractor.mjs'

export const defaultContextChars = 16000

export function validChatContextChars(value) {
    const text = String(value ?? '').trim()
    return /^\d+$/.test(text) && Number(text) >= 4000 && Number(text) <= 64000
}

export function chatContextChars(env = process.env) {
    const value = env.HOUSEHOLD_CHAT_CONTEXT_CHARS
    return validChatContextChars(value) ? Number(value) : defaultContextChars
}

const summaryHeading = '较早对话摘要（按时间排序，仅作历史参考）\n'
const maxSummaryChars = 3200
const durable = /决定|确定|约定|计划|预算|要求|目标|接下来|下一步|待办|记住|以后|偏好|喜欢|名字|叫做|必须|不能|不要|选择|选定|改为|改成/
const filler = /^(?:嗯+|好的?|收到|明白了?|谢谢你?|不客气|你好|在吗|继续|没问题)[。！？!？.]*$/

// Extract sentences, keeping their original order and speaker. Avoid turning
// a suggestion, a question or an old device reading into a confirmed fact.
function excerpt(text, limit) {
    const sentences = new Set(text.split(/(?<=[。！？!?；;])|\n+/u)
        .map(s => s.trim()).filter(s => s && !filler.test(s)))
    const selected = [...sentences].map((s, index) => ({
        s, index, score: Number(durable.test(s)) * 4 + Number(/\d/.test(s)) + Number(index === 0),
    })).sort((a, b) => b.score - a.score || a.index - b.index)
    const kept = []
    for (const { s, index } of selected) {
        if (kept.length && s.length > limit) continue
        const part = s.length <= limit ? s : s.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '') + '…'
        kept.push({ part, index })
        limit -= part.length + 1
        if (limit < 8 || kept.length === 2) break
    }
    return kept.sort((a, b) => a.index - b.index).map(item => item.part).join(' ')
}

// Keep room for recent developments as well as older user constraints.
// The cache is bounded independently of the size of this particular prompt.
function selectNotes(notes, budget) {
    let remaining = budget - summaryHeading.length - 2
    const ranked = notes.map((note, index) => ({
        note, index,
        score: Number(durable.test(note.用户)) * 2 + (index + 1) / notes.length + Number(index >= notes.length - 3) * 3,
    })).sort((a, b) => b.score - a.score)
    const kept = []
    for (const item of ranked) {
        const cost = JSON.stringify(item.note).length + 1
        if (cost > remaining) continue
        kept.push(item)
        remaining -= cost
    }
    return kept.sort((a, b) => a.index - b.index).map(item => item.note)
}

function rollUp(notes, rows) {
    let questions = []
    for (const row of rows) {
        if (row.role === 'user') {
            questions.push(row.content)
            continue
        }
        const inputs = questions
        questions = []
        if (!inputs.length || inputs.some(text => declinesMemory(text) || forgetRequest(text) || isSensitiveMemory(text))
            || isSensitiveMemory(row.content)) continue
        const user = excerpt(inputs.join('\n'), 110)
        const answer = excerpt(row.content, 140)
        if (!user && !answer) continue
        const prior = notes.findIndex(note => note.用户 === user && note.管家 === answer)
        if (prior >= 0) notes.splice(prior, 1)
        notes.push({ 用户: user, 管家: answer })
        if (notes.length > 200) notes = selectNotes(notes, maxSummaryChars)
    }
    return selectNotes(notes, maxSummaryChars)
}

export function createChatContext(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_context_summaries (
        session_key TEXT PRIMARY KEY, revision TEXT NOT NULL,
        through_id INTEGER NOT NULL, notes_json TEXT NOT NULL
    )`)
    const read = db.prepare(`SELECT through_id, notes_json FROM chat_context_summaries
        WHERE session_key=? AND revision=? AND through_id>?`)
    const save = db.prepare(`INSERT OR REPLACE INTO chat_context_summaries
        (session_key, revision, through_id, notes_json) VALUES (?, ?, ?, ?)`)
    const newest = db.prepare(`SELECT id, role, content FROM conversation_turns
        WHERE session_key=? AND id>? ORDER BY id DESC`)
    const older = db.prepare(`SELECT role, content FROM conversation_turns
        WHERE session_key=? AND id>? AND id<=? ORDER BY id`)

    return function conversationContext(sessionKey, {
        floor = 0, revision = '', maxChars = chatContextChars(), incomingChars = 0,
    } = {}) {
        const cached = read.get(sessionKey, revision, floor)
        const through = cached?.through_id ?? floor
        let notes = cached ? JSON.parse(cached.notes_json) : []
        const budget = Math.max(0, maxChars - incomingChars)
        const summaryBudget = Math.min(maxSummaryChars, Math.floor(budget / 4))
        const render = () => {
            const visible = selectNotes(notes, summaryBudget)
            return visible.length ? summaryHeading + JSON.stringify(visible) : ''
        }
        let summary = render()
        const turns = []
        let used = 0
        let cutoff = through
        let keep = 0
        // Only visit the unsummarized tail. Account for role framing and split
        // *after* an answer, so a question and its follow-up stay together.
        for (const turn of newest.iterate(sessionKey, through)) {
            if (turn.role === 'assistant' && used <= budget * 0.7) {
                cutoff = turn.id
                keep = turns.length
            }
            used += turn.content.length + 16
            turns.push(turn)
            if (used + summary.length > budget) break
        }
        if (used + summary.length > budget) {
            if (cutoff > through) {
                notes = rollUp(notes, older.iterate(sessionKey, through, cutoff))
                save.run(sessionKey, revision, cutoff, JSON.stringify(notes))
                summary = render()
            }
            turns.length = keep
        }
        return { turns: turns.reverse(), summary }
    }
}
