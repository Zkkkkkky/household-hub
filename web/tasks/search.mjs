import { isSensitiveMemory } from '../memory-extractor.mjs'

const maxBytes = 256 * 1024

function text(value, limit) {
    if (typeof value !== 'string') return ''
    return value.slice(0, limit).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/<[^>]*>/gu, '').trim()
}

// A result grants no permission to visit the page, follow links or load images.
function snippet(item) {
    if (typeof item?.url !== 'string' || !URL.canParse(item.url)) return []
    const url = new URL(item.url)
    const title = text(item.title, 120)
    const summary = text(item.description, 450)
    if (url.protocol !== 'https:' || url.username || url.password || !title || !summary) return []
    return [{ site: url.hostname, title, summary, age: text(item.age, 48) }]
}

async function lookup(query, freshness, key, signal) {
    const url = new URL('https://api.search.brave.com/res/v1/web/search')
    url.search = new URLSearchParams({
        q: query, count: 5, country: 'ALL', safesearch: 'strict', result_filter: 'web',
        text_decorations: false, spellcheck: false, ...(freshness && { freshness }),
    })
    const response = await fetch(url, {
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        headers: { Accept: 'application/json', 'X-Subscription-Token': key },
    })
    if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) {
        await response.body?.cancel()
        return { status: 'unavailable', message: '公开检索不可用，请检查网络、密钥和剩余额度。' }
    }
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
        size += chunk.length
        if (size > maxBytes) return { status: 'too_large' }
        chunks.push(chunk)
    }
    const items = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.web?.results
    const results = Array.isArray(items) ? items.slice(0, 5).flatMap(snippet) : []
    return { status: results.length ? 'ok' : 'no_results', source: 'Brave Search', results }
}

export function taskSearchTool(goal, key) {
    let remaining = 3
    return {
        name: 'search_public_web',
        label: '公开网页检索',
        description: '仅在任务明确需要时通过 Brave Search 查询公开信息。只返回网页摘要及来源，每次任务最多检索三次。',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', minLength: 2, maxLength: 80, description: '只选任务目标中连续出现的公开主题原文，不含私人资料、家庭信息或工具返回值。' },
                freshness: { type: 'string', enum: ['pd', 'pw', 'pm'], description: '可限定网页日期为最近一天、一周或一月。' },
            },
            required: ['query'], additionalProperties: false,
        },
        executionMode: 'sequential',
        async execute(_id, { query, freshness }, signal) {
            const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], details: {} })
            if (!key || typeof query !== 'string' || !goal.includes(query) || isSensitiveMemory(goal) ||
                !/^[\p{L}\p{M}\p{N} ·.\-+]{2,80}$/u.test(query) || !/\p{L}/u.test(query) ||
                (freshness !== undefined && !['pd', 'pw', 'pm'].includes(freshness))) {
                return result({ status: 'rejected', message: '只可检索任务目标中的连续公开主题，不能包含敏感资料。' })
            }
            if (remaining-- <= 0) return result({ status: 'budget_exceeded' })
            return result(await lookup(query, freshness, key, signal))
        },
    }
}
