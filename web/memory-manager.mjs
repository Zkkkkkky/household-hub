import { randomUUID } from 'node:crypto'
import { conversationTopics, declinesMemory, extractMemories, forgetRequest, isSensitiveMemory } from './memory-extractor.mjs'
import { createMemoryRetriever, formatMemoryContext } from './memory-retriever.mjs'
import { createLearningStore } from './learning-store.mjs'

const shared = 'household'
const categories = new Set(['preference', 'device_note', 'schedule', 'incident', 'temporary', 'family', 'rule', 'summary', 'habit'])
const now = () => new Date().toISOString()
const canonical = value => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')

function fail(message, status = 400) {
    throw Object.assign(new Error(message), { status })
}

function text(value, limit) {
    if (typeof value !== 'string') fail('请填写记忆标题和内容。')
    const clean = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim()
    if (!clean || clean.length > limit) fail(`请填写 1 到 ${limit} 字的文本。`)
    return clean
}

function validate(input) {
    const key = text(input?.key, 64)
    const value = text(input?.value, 500)
    if (!canonical(key)) fail('请输入有效的记忆标题。')
    if (isSensitiveMemory(key + ' ' + value)) fail('不能保存账号凭据、密钥等敏感信息。')
    const { category = 'preference', importance = 3, pinned = false } = input
    if (!categories.has(category)) fail('不支持这种记忆分类。')
    if (!Number.isInteger(importance) || importance < 1 || importance > 5) fail('重要程度应为 1 到 5。')
    if (typeof pinned !== 'boolean') fail('固定状态无效。')
    let expiresAt = null
    if (input.expiresAt != null && input.expiresAt !== '') {
        if (typeof input.expiresAt !== 'string' || !(Date.parse(input.expiresAt) > Date.now())) fail('有效期应晚于当前时间。')
        expiresAt = new Date(input.expiresAt).toISOString()
    }
    if (category === 'temporary' && !expiresAt) fail('临时记忆需要设置有效期。')
    return { key, value, category, importance, pinned, expiresAt }
}

function repeatsFact(answer, row) {
    const reply = canonical(answer)
    const detail = canonical(row.value).replace(/^我(?:平时|通常|以后|一般)?(?:喜欢|习惯|偏好|改)?/, '')
    if (detail.length >= 2 && reply.includes(detail)) return true
    const measurement = row.value.match(/\d{1,3}\s*(?:摄氏度|度|°C|℃|%|毫升)/iu)
    return measurement && reply.includes(canonical(measurement[0]))
}

export function transaction(db, fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
        const result = fn()
        db.exec('COMMIT')
        return result
    } catch (error) {
        db.exec('ROLLBACK')
        throw error
    }
}

function migrate(db) {
    const columns = db.prepare('PRAGMA table_info(household_memory)').all()
    const legacy = columns.length && !columns.some(col => col.name === 'owner')
    if (legacy) db.exec('ALTER TABLE household_memory RENAME TO old_household_memory')
    db.exec(`
        CREATE TABLE IF NOT EXISTS household_memory (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, key TEXT NOT NULL, topic TEXT NOT NULL,
            category TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('pending','confirmed')),
            pinned INTEGER NOT NULL DEFAULT 0, importance INTEGER NOT NULL DEFAULT 3,
            confidence REAL NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            expires_at TEXT, UNIQUE(owner,topic,status)
        );
        CREATE INDEX IF NOT EXISTS memory_expiry ON household_memory(expires_at) WHERE expires_at IS NOT NULL;
        CREATE TABLE IF NOT EXISTS memory_settings (
            owner TEXT PRIMARY KEY, auto_remember INTEGER NOT NULL DEFAULT 1,
            revision INTEGER NOT NULL DEFAULT 0, history_floor INTEGER NOT NULL DEFAULT 0,
            summarized_until INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS memory_origins (
            memory_id TEXT NOT NULL REFERENCES household_memory(id) ON DELETE CASCADE,
            turn_id INTEGER NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE,
            PRIMARY KEY(memory_id, turn_id)
        );
        CREATE INDEX IF NOT EXISTS memory_origin_turn ON memory_origins(turn_id);
        CREATE TABLE IF NOT EXISTS memory_summary_facts (
            fact_id TEXT NOT NULL REFERENCES household_memory(id) ON DELETE CASCADE,
            summary_id TEXT NOT NULL REFERENCES household_memory(id) ON DELETE CASCADE,
            PRIMARY KEY(fact_id, summary_id)
        );
    `)
    if (legacy) {
        const insert = db.prepare(`INSERT INTO household_memory
            (id,owner,key,topic,category,value,source,status,created_at,updated_at)
            VALUES (?,'household',?,?,?,?,'legacy','confirmed',?,?)`)
        const seen = new Set()
        for (const row of db.prepare('SELECT * FROM old_household_memory ORDER BY updated_at DESC').all()) {
            // Preserve distinct historical titles even when normalization now considers them synonyms.
            const topic = canonical(row.key)
            insert.run(randomUUID(), row.key, seen.has(topic) ? randomUUID() : topic, row.category,
                row.value, row.updated_at, row.updated_at)
            seen.add(topic)
        }
        db.exec('DROP TABLE old_household_memory')
    }
}

function present(row, isAdmin = false) {
    return {
        id: row.id, key: row.key, value: row.value, category: row.category,
        scope: row.owner === shared ? 'household' : 'personal', source: row.source,
        status: row.status, pinned: Boolean(row.pinned), importance: row.importance,
        confidence: row.confidence, createdAt: row.created_at, updatedAt: row.updated_at,
        expiresAt: row.expires_at, editable: row.owner !== shared || isAdmin,
    }
}

// Count a topic at most once per completed exchange, even when the user
// adds several follow-up messages while the assistant is answering.
function topicSummary(turns, complete) {
    const counts = new Map()
    const exchange = new Set()
    for (const turn of turns) {
        if (turn.role === 'user' && /[?？]|吗|呢|多少|怎么|几[点度号月]|什么|如何|是否|查一?下|帮我查/.test(turn.content)) {
            for (const topic of conversationTopics([turn])) exchange.add(topic)
        }
        if (turn.role === 'assistant') {
            for (const topic of exchange) counts.set(topic, (counts.get(topic) || 0) + 1)
            exchange.clear()
        }
    }
    const frequent = [...counts.keys()].filter(topic => counts.get(topic) >= 2).slice(-10)
    const others = complete ? conversationTopics(turns).filter(topic => !frequent.includes(topic)).slice(-10) : []
    return (frequent.length ? '近期多次问到' + frequent.join('、') + '。' : '') +
        (others.length ? '讨论过' + others.join('、') + '。' : '')
}

export function createMemoryManager(db, { habitClock, recentTurns, conversationContext, insertExchange } = {}) {
    db.exec('PRAGMA foreign_keys = ON')
    const retriever = transaction(db, () => {
        migrate(db)
        return createMemoryRetriever(db)
    })
    const find = db.prepare('SELECT * FROM household_memory WHERE owner=? AND topic=? AND status=?')
    const byId = db.prepare('SELECT * FROM household_memory WHERE id=? AND owner IN (?, ?)')
    const settings = db.prepare('SELECT * FROM memory_settings WHERE owner=?')
    const link = db.prepare(`INSERT OR IGNORE INTO memory_origins(memory_id,turn_id)
        SELECT ?,id FROM conversation_turns WHERE id=?`)
    const remove = db.prepare('DELETE FROM household_memory WHERE id=?')
    const upsert = db.prepare(`INSERT INTO household_memory
        (id,owner,key,topic,value,category,source,status,pinned,importance,confidence,created_at,updated_at,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET key=excluded.key,topic=excluded.topic,value=excluded.value,
        category=excluded.category,source=excluded.source,status=excluded.status,pinned=excluded.pinned,
        importance=excluded.importance,confidence=excluded.confidence,updated_at=excluded.updated_at,
        expires_at=excluded.expires_at`)
    const ageOut = db.prepare('SELECT * FROM household_memory WHERE expires_at <= ?')
    const nextExpiry = db.prepare('SELECT min(expires_at) AS stamp FROM household_memory WHERE expires_at IS NOT NULL')
    let voiceVersion = 0
    const resetContext = db.prepare(`INSERT INTO memory_settings(owner,revision,history_floor,summarized_until)
        VALUES (?,1,?,?) ON CONFLICT(owner) DO UPDATE SET revision=revision+1,
        history_floor=excluded.history_floor,summarized_until=excluded.summarized_until`)
    const lastTurn = db.prepare('SELECT coalesce(max(id),0) AS id FROM conversation_turns')
    const clearOrigin = db.prepare('DELETE FROM conversation_turns WHERE id IN (SELECT turn_id FROM memory_origins WHERE memory_id=?)')
    const clearContextSummary = db.prepare('DELETE FROM chat_context_summaries WHERE session_key=?')
    const clearSummaries = db.prepare(`DELETE FROM household_memory WHERE category='summary' AND source IN ('summary','voice') AND id IN
        (SELECT summary_id FROM memory_summary_facts WHERE fact_id=?)`)
    const learning = createLearningStore(db, { saveCandidate: save, topicOf: canonical, now: habitClock })
    const resumed = new Set()

    function invalidate(row, { eraseSource = false } = {}) {
        voiceVersion++
        // Old messages may paraphrase the fact. Keep unrelated visible history, but never
        // replay pre-edit transcripts to a new model instance, including after restart.
        const floor = lastTurn.get().id
        resetContext.run(row.owner, floor, floor)
        if (row.owner === shared) db.exec('DELETE FROM chat_context_summaries')
        else clearContextSummary.run(row.owner)
        // Correcting or expiring a learned preference must not prune the archive.
        if (eraseSource) clearOrigin.run(row.id)
        clearSummaries.run(row.id)
    }

    function expire() {
        const expired = ageOut.all(now())
        if (expired.length) transaction(db, () => {
            for (const row of expired) {
                learning.feedback(row, 'delete')
                // The one-day voice topic card contains only topic labels.
                // Its routine expiry must not reset the entire shared chat.
                if (row.source !== 'voice' || row.category !== 'summary') invalidate(row)
                remove.run(row.id)
            }
        })
    }

    function save(owner, input, { source, status = 'confirmed', confidence = 1, previous, originIds = [] }) {
        const item = validate(input)
        if (item.expiresAt || previous?.expires_at) voiceVersion++
        const topic = canonical(item.key)
        const timestamp = now()
        const id = previous?.id || randomUUID()
        const existing = find.get(owner, topic, status)
        if (existing && existing.id !== id) fail('已有相同标题的记忆，请编辑已有条目。', 409)
        if (previous && (previous.value !== item.value || previous.key !== item.key) &&
            source !== 'summary' && source !== 'habit' && !(source === 'voice' && item.category === 'summary')) {
            invalidate(previous)
        }
        upsert.run(id, owner, item.key, topic, item.value, item.category, source, status,
            Number(item.pinned), item.importance, confidence, timestamp, timestamp, item.expiresAt)
        for (const turnId of originIds) if (turnId) link.run(id, turnId)
        return byId.get(id, owner, shared)
    }

    function search(params) {
        return retriever.search(params).filter(row => !isSensitiveMemory(row.key + ' ' + row.value))
    }

    function forMember(owner, isAdmin = false) {
        if (!/^member:[a-z0-9_-]+$/i.test(owner)) fail('无法确认当前家庭成员。', 403)
        function autoRemember() {
            return settings.get(owner)?.auto_remember !== 0
        }
        function contextState() {
            expire()
            const personal = settings.get(owner)
            const family = settings.get(shared)
            return {
                revision: `${personal?.revision || 0}.${family?.revision || 0}`,
                sharedRevision: family?.revision || 0,
                floor: Math.max(personal?.history_floor || 0, family?.history_floor || 0),
            }
        }

        function list({ q = '', category = '', scope = '', room, device, since, until } = {}) {
            expire()
            transaction(db, () => {
                learning.sync(owner)
                if (isAdmin) learning.sync(shared)
            })
            const rows = search({ owner, query: q.slice(0, 160), category, scope, room, device, since, until,
                mode: 'list', includePending: true, limit: 10000 })
            return {
                memberAvailable: true, isAdmin, autoRemember: autoRemember(), ...learning.settings(owner, isAdmin),
                memories: rows.filter(row => row.owner !== shared || isAdmin || row.status === 'confirmed')
                    .map(row => ({ ...present(row, isAdmin), ...learning.describe(row) })),
            }
        }

        function create(input, importedTopics = null) {
            const scope = input?.scope ?? 'personal'
            if (!['personal', 'household'].includes(scope)) fail('无效的可见范围。')
            const target = scope === 'personal' ? owner : shared
            if (target === shared && !isAdmin) fail('只有管理员可修改全家共享记忆。', 403)
            const item = validate(input)
            const status = importedTopics && input.status === 'pending' ? 'pending' : 'confirmed'
            const topic = canonical(item.key)
            if (importedTopics) {
                const token = target + ':' + topic
                if (find.get(target, topic, status) || (!importedTopics.has(token) &&
                    (find.get(target, topic, 'confirmed') || find.get(target, topic, 'pending')))) return false
                importedTopics.add(token)
            }
            save(target, item, { source: importedTopics ? 'import' : 'manual', status, confidence: status === 'pending' ? 0.5 : 1 })
            return true
        }

        function manage(input) {
            expire()
            const { action, id } = input || {}
            return transaction(db, () => {
                if (action === 'settings') {
                    const flags = ['autoRemember', 'habitLearning', 'householdLearning', 'voiceMemory']
                    const changes = flags.filter(key => Object.hasOwn(input, key))
                    if (!changes.length || changes.some(key => typeof input[key] !== 'boolean')) fail('记忆设置无效。')
                    if (changes.includes('householdLearning') && !isAdmin) fail('只有管理员可设置家庭习惯学习。', 403)
                    if (changes.includes('autoRemember')) {
                        db.prepare(`INSERT INTO memory_settings(owner,auto_remember,summarized_until)
                            VALUES (?,?,?) ON CONFLICT(owner) DO UPDATE SET auto_remember=excluded.auto_remember,
                            summarized_until=excluded.summarized_until`).run(owner, Number(input.autoRemember), lastTurn.get().id)
                    }
                    learning.update(owner, input)
                    voiceVersion++
                } else if (action === 'import') {
                    if (!Array.isArray(input.memories) || !input.memories.length || input.memories.length > 2000) {
                        fail('每次可导入 1 到 2,000 条记忆。')
                    }
                    let imported = 0
                    const importedTopics = new Set()
                    for (const item of input.memories) {
                        if (item?.scope === 'household' && !isAdmin) continue
                        if (item?.expiresAt && Date.parse(item.expiresAt) <= Date.now()) continue
                        if (create(item, importedTopics)) imported++
                    }
                    return { ok: true, imported, skipped: input.memories.length - imported }
                } else if (action === 'create') {
                    create(input.memory)
                } else {
                    if (!['update', 'confirm', 'delete', 'ignore', 'pin'].includes(action)) fail('未知的记忆操作。')
                    const row = byId.get(text(id, 80), owner, shared)
                    if (!row) fail('记忆不存在或已失效。', 404)
                    if (row.owner === shared && !isAdmin) fail('只有管理员可修改全家共享记忆。', 403)
                    if (['confirm', 'ignore'].includes(action) && row.status !== 'pending') fail('该条记忆已确认。', 409)
                    learning.feedback(row, action)
                    if (action === 'delete' || action === 'ignore') {
                        if (row.source !== 'habit' || row.status === 'confirmed') invalidate(row, { eraseSource: true })
                        remove.run(row.id)
                    } else if (action === 'pin') {
                        if (typeof input.pinned !== 'boolean') fail('固定状态无效。')
                        db.prepare('UPDATE household_memory SET pinned=?,updated_at=? WHERE id=?').run(Number(input.pinned), now(), row.id)
                    } else if (action === 'confirm') {
                        const old = find.get(row.owner, row.topic, 'confirmed')
                        if (old) {
                            invalidate(old)
                            remove.run(old.id)
                        }
                        db.prepare("UPDATE household_memory SET status='confirmed',confidence=1,pinned=?,updated_at=? WHERE id=?")
                            .run(Number(Boolean(old?.pinned || row.pinned)), now(), row.id)
                    } else {
                        if (!input.memory || typeof input.memory !== 'object') fail('请填写记忆内容。')
                        save(row.owner, { ...present(row), ...input.memory }, { previous: row, source: 'manual', status: row.status })
                    }
                }
                return { ok: true }
            })
        }

        function forget(message) {
            const request = forgetRequest(message)
            if (!request) return null
            expire()
            const topic = canonical(request.query)
            const rows = db.prepare('SELECT * FROM household_memory WHERE owner=? AND topic=?').all(owner, topic)
            if (!rows.length) return { tools: [], answer: '没有找到标题完全匹配的个人记忆。可以在记忆中心搜索并删除。' }
            transaction(db, () => {
                for (const row of rows) {
                    learning.feedback(row, 'delete')
                    invalidate(row, { eraseSource: true })
                    remove.run(row.id)
                }
            })
            return { tools: [], historyChanged: true, answer: '已忘记这项个人记忆，并清理了关联的来源对话。' }
        }

        function learn(input, source, originIds) {
            // A tentative statement is not a lasting preference. Leave it out
            // of both recall and the review queue, even after a voice call.
            if (input.status === 'pending') return null
            const topic = canonical(input.key)
            const old = find.get(owner, topic, 'confirmed')
            if (old && canonical(old.value) === canonical(input.value)) {
                for (const id of originIds) if (id) link.run(old.id, id)
                return old
            }
            if (old && (old.pinned || ['manual', 'import', 'habit'].includes(old.source))) return null
            // Retire an earlier conversational suggestion when the member
            // states a clear preference. Leave independent reviews alone.
            const candidate = find.get(owner, topic, 'pending')
            if (candidate && ['auto', 'chat', 'voice'].includes(candidate.source)) {
                invalidate(candidate)
                remove.run(candidate.id)
            }
            return save(owner, input, { previous: old, originIds, source, confidence: input.confidence ?? 1 })
        }

        function remember(message, input, origin = 'chat') {
            if (declinesMemory(message)) fail('本条消息已要求不保存。')
            if (isSensitiveMemory(message) || isSensitiveMemory(input.key + ' ' + input.value)) fail('不能保存敏感信息。')
            const explicit = /^(?:请|麻烦你)?(?:帮我|给我|你)?(?:记住|记下|记一下|记得|记录一下)/u.test(message.replace(/\s+/gu, ''))
            if (origin === 'voice' && (!learning.settings(owner).voiceMemory || !explicit)) fail('未授权语音保存记忆。', 403)
            const facts = extractMemories(message)
            if (!explicit && (!autoRemember() || !facts.length)) fail('请在当前消息中明确说明要记住的内容。')
            const fact = facts.find(item => canonical(item.key) === canonical(input.key)) || facts[0]
            if (!fact && (!canonical(input.value) || !canonical(message).includes(canonical(input.value)))) fail('只能记录当前消息中明确提供的内容。')
            const item = fact || validate(input)
            return transaction(db, () => {
                const row = learn(item, explicit ? origin : 'auto', [])
                if (!row) fail(item.status === 'pending' ? '表述不够明确，未保存。' : '已保留原有记忆，未覆盖。', 409)
                return present(row, isAdmin)
            })
        }

        function finishVoice(facts, summary, referenced) {
            if (!autoRemember() || !learning.settings(owner).voiceMemory) return
            transaction(db, () => {
                const ids = new Set(referenced)
                for (const item of facts) {
                    const row = learn({ ...item, confidence: Math.min(0.8, item.confidence) }, 'voice', item.originIds || [])
                    if (row) ids.add(row.id)
                }
                if (!summary) return
                const key = '最近通话话题'
                const previous = find.get(owner, canonical(key), 'confirmed')
                if (previous && (previous.source !== 'voice' || previous.pinned || previous.category !== 'summary')) return
                const row = save(owner, {
                    key, value: summary, category: 'summary', importance: 1,
                    expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
                }, { previous, source: 'voice', confidence: 0.85 })
                db.prepare('DELETE FROM memory_summary_facts WHERE summary_id=?').run(row.id)
                const associate = db.prepare('INSERT OR IGNORE INTO memory_summary_facts VALUES (?,?)')
                for (const id of ids) {
                    if (id !== row.id && byId.get(id, owner, shared)) associate.run(id, row.id)
                }
            })
        }

        function summarize(turns) {
            const prefs = settings.get(owner)
            const floor = Math.max(prefs?.summarized_until || 0, prefs?.history_floor || 0, settings.get(shared)?.history_floor || 0)
            const recent = turns.filter(turn => turn.id > floor)
            if (recent.length < 4 || recent.at(-1).role !== 'assistant') return
            const complete = recent.length >= 12
            const value = topicSummary(recent, complete)
            const first = recent[0]
            const key = '对话摘要 ' + first.createdAt.slice(0, 10) + ' · ' + first.id
            const previous = find.get(owner, canonical(key), 'confirmed')
            const writable = !previous || (previous.source === 'summary' && !previous.pinned)
            if (value && writable && previous?.value !== value) {
                const summary = save(owner, { key, value, category: 'summary', importance: 1 },
                    { previous, source: 'summary', confidence: 0.8 })
                db.prepare(`INSERT OR IGNORE INTO memory_summary_facts(fact_id, summary_id)
                    SELECT m.id,? FROM household_memory m JOIN memory_origins o ON o.memory_id=m.id
                    WHERE m.owner=? AND o.turn_id BETWEEN ? AND ?`).run(summary.id, owner, first.id, recent.at(-1).id)
                const related = search({ owner, query: value, scope: 'personal', includePinned: false, limit: 20 })
                const associate = db.prepare('INSERT OR IGNORE INTO memory_summary_facts VALUES (?,?)')
                for (const fact of related) {
                    if (fact.source !== 'summary') associate.run(fact.id, summary.id)
                }
                db.prepare(`DELETE FROM household_memory WHERE id IN (
                    SELECT id FROM household_memory WHERE owner=? AND source='summary' AND pinned=0
                    ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET 8)`).run(owner)
            }
            // Keep the same card open for this batch until the ordinary cutoff.
            if (!complete) return
            db.prepare(`INSERT INTO memory_settings(owner,summarized_until) VALUES (?,?)
                ON CONFLICT(owner) DO UPDATE SET summarized_until=excluded.summarized_until`).run(owner, recent.at(-1).id)
        }

        function linkSources(answer, originIds, toolIds, recalledIds) {
            for (const id of toolIds) {
                if (byId.get(id, owner, owner)) for (const turnId of originIds) if (turnId) link.run(id, turnId)
            }
            // Avoid retaining a direct restatement in the visible chat after forgetting.
            // A pinned fact alone does not make unrelated chats its source.
            for (const id of recalledIds) {
                const row = byId.get(id, owner, owner)
                if (row && repeatsFact(answer, row)) link.run(id, originIds.at(-1))
            }
        }

        function afterTurn(messages, answer, tools, originIds, turns, toolIds = [], recalledIds = []) {
            transaction(db, () => {
                linkSources(answer, originIds, toolIds, recalledIds)
                if (!autoRemember()) return
                const latest = new Map()
                for (const message of messages) {
                    for (const item of extractMemories(message, { answer, tools })) {
                        latest.set(canonical(item.key), item)
                    }
                }
                for (const item of latest.values()) learn(item, 'auto', originIds)
                summarize(turns)
            })
        }

        // Resume an unfinished summary once, on the member's first use after
        // startup. Only use topic labels, never replay old messages as facts.
        if (recentTurns && !resumed.has(owner)) {
            if (autoRemember()) transaction(db, () => summarize(recentTurns(owner, 50)))
            resumed.add(owner)
        }
        return {
            list, manage, remember, forget, afterTurn, contextState, finishVoice,
            voiceHistory(incomingChars) {
                if (!learning.settings(owner).voiceMemory) fail('未授权个人通话。', 403)
                return conversationContext(owner, { ...contextState(), incomingChars })
            },
            appendVoice(text, answer, toolIds, recalledIds) {
                return transaction(db, () => {
                    if (!learning.settings(owner).voiceMemory) fail('未授权个人通话。', 403)
                    const ids = insertExchange(owner, [text], answer, [], 'voice')
                    linkSources(answer, ids, toolIds, recalledIds)
                    return ids
                })
            },
            forSuggestions() {
                // A background page refresh must not materialize new habit candidates.
                expire()
                return search({ owner, limit: 10000 }).filter(row =>
                    ['preference', 'habit', 'incident', 'rule'].includes(row.category))
                    .map(row => ({ ...present(row, isAdmin), ...learning.describe(row) }))
            },
            preferences: () => ({ autoRemember: autoRemember(), ...learning.settings(owner, isAdmin) }),
            observe(event) {
                transaction(db, () => learning.observe(owner, event))
            },
            voiceContext(topics) {
                const rows = search({ owner, query: topics, limit: 8 })
                return formatMemoryContext(rows, 1400)
            },
            context(query, recalledIds) {
                const overview = /^(?:你)?(?:还)?(?:记得|记住了|知道)(?:我|关于我)?(?:哪些|什么)|^(?:我|我的)(?:有哪些|有什么)?偏好(?:是什么|有哪些)/u.test(query)
                const rows = search({ owner, query: overview ? '' : query, limit: 10 })
                if (/通话|刚才说|刚聊|接着聊|继续刚才|刚才聊|刚说到/.test(query)) {
                    const summary = find.get(owner, canonical('最近通话话题'), 'confirmed')
                    if (summary?.source === 'voice' && !rows.some(row => row.id === summary.id)) rows.unshift(summary)
                }
                for (const row of rows) if (row.owner === owner) recalledIds?.add(row.id)
                return formatMemoryContext(rows)
            },
            recall({ query = '', room, device, scene, since, until, category, scope } = {}) {
                return search({ owner, query, room, device, scene, since, until, category, scope, includePinned: false, limit: 20 })
                    .map(row => present(row, isAdmin))
            },
        }
    }

    return {
        forMember, expire,
        voiceVersion: () => voiceVersion,
        nextExpiry: () => Date.parse(nextExpiry.get().stamp) || Infinity,
        householdLearning: () => learning.enabled(shared),
        observeHousehold(event, actor) {
            if (event.source === 'ha_manual' && actor?.startsWith('member:') && learning.enabled(actor)) {
                transaction(db, () => learning.observe(shared, event))
            }
        },
        sharedRevision() {
            expire()
            return settings.get(shared)?.revision || 0
        },
        sharedVoiceContext() {
            return formatMemoryContext(search({ owner: shared, limit: 6 }), 1200)
        },
        recallShared({ query = '', room, device, scene, since, until } = {}) {
            return search({ owner: shared, scope: 'household', query, room, device, scene, since, until,
                includePinned: false, limit: 12 }).map(row => present(row))
        },
        listShared(limit = 30) {
            return search({ owner: shared, limit: Math.min(100, Number(limit) || 30) }).map(row => present(row))
        },
        setShared(key, input) {
            return transaction(db, () => present(save(shared, { ...input, key }, {
                source: 'manual', previous: find.get(shared, canonical(key), 'confirmed'),
            })))
        },
        deleteShared(key) {
            const row = find.get(shared, canonical(key), 'confirmed')
            if (!row) return false
            transaction(db, () => {
                invalidate(row, { eraseSource: true })
                remove.run(row.id)
            })
            return true
        },
    }
}
