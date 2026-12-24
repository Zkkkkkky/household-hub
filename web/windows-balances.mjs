// Private desktop action. Only the display fields below may reach the window.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { resolveAgentConfig } from './agent.mjs'
import { readDashboardEnv, updateDashboardEnv } from './dashboard-env.mjs'
import { profileKeys, providerLabels, savedProfile } from './model-profiles.mjs'

const openai = {
    scope: '组织共享', billingUrl: 'https://platform.openai.com/settings/organization/billing/overview',
    bases: ['https://api.openai.com/v1', 'https://api.openai.com'],
    detail: '项目 Key 无法查询组织余额。请在账单中选择关联的组织，Pro 赠额见 Credit grants。',
}
const providers = {
    deepseek: {
        scope: '账号共享', billingUrl: 'https://platform.deepseek.com/usage',
        bases: ['https://api.deepseek.com', 'https://api.deepseek.com/v1'],
        query: deepSeekBalance,
    },
    openai, 'openai-responses': openai,
    anthropic: {
        scope: '组织共享', billingUrl: 'https://platform.claude.com/spending/billing',
        bases: ['https://api.anthropic.com', 'https://api.anthropic.com/v1'],
        detail: '请在 Claude 控制台查看组织余额。',
    },
    google: {
        scope: '结算账号', billingUrl: 'https://aistudio.google.com/billing',
        bases: ['https://generativelanguage.googleapis.com/v1beta', 'https://generativelanguage.googleapis.com/v1'],
        detail: '请在 AI Studio 核对项目及其结算账号。',
    },
}

function inventory(env, active) {
    const entries = []
    function add(id, name, usage, key, info, context = '') {
        if (!key) return
        const { scope, billingUrl = '', detail = '', currency = 'USD', query, canRecord = !query } = info
        const mask = key.length > 8 ? '••••' + key.slice(-4) : '••••'
        const item = { id, name, usage, mask, scope, billingUrl, detail, status: 'unsupported', amount: '', checkedAt: '',
            canRecord, currency, value: '', recordRevision: '' }
        entries.push({ key, item, context, query })
    }
    for (const id of new Set([active, ...Object.keys(providerLabels)])) {
        const current = id === active
        const key = env[current ? 'HOUSEHOLD_AGENT_API_KEY' : profileKeys(id).apiKey]?.trim()
        if (!key) continue
        let profile
        try { profile = current ? resolveAgentConfig(env) : savedProfile(env, id) } catch { /* Show invalid entries too. */ }
        const known = Object.hasOwn(providerLabels, id)
        const name = known ? providerLabels[id] : '其他对话接口'
        const usage = current ? '默认对话' : '备用对话'
        let info
        if (!profile || /\s/.test(key)) {
            info = { scope: '未核实', detail: '配置不完整，请先检查该厂商的接口和密钥。', canRecord: false }
        } else if (Object.hasOwn(providers, id) && providers[id].bases.includes(profile.baseUrl)) {
            info = providers[id]
        } else if (id === 'ollama' && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(profile.baseUrl).hostname)) {
            info = { scope: '本机接口', detail: '本地 Ollama 没有云端账户余额。', canRecord: false }
        } else {
            info = { scope: '自定义接口', detail: '请向实际接入的服务商查询，密钥不会转发给其他厂商。' }
        }
        add(known ? id : 'other', name, usage, key, info, profile?.baseUrl)
    }
    const international = env.DASHSCOPE_REGION?.trim() === 'ap-southeast-1'
    add('voice', '阿里云百炼', '语音与看图', env.DASHSCOPE_API_KEY?.trim(), {
        scope: '云账号共享', currency: international ? 'USD' : 'CNY',
        billingUrl: international
            ? 'https://billing-cost.console.alibabacloud.com/fortune/billing-account'
            : 'https://billing-cost.console.aliyun.com/home',
        detail: '百炼 Key 无法查询云账户余额，请在「费用与成本」查看可用额度。',
    }, JSON.stringify([env.DASHSCOPE_REGION?.trim() || 'cn-beijing', env.DASHSCOPE_WORKSPACE_ID?.trim()]))
    add('search', 'Brave Search', '联网搜索', env.HOUSEHOLD_TASK_SEARCH_KEY?.trim(), {
        scope: '订阅额度', billingUrl: 'https://api-dashboard.search.brave.com/app',
        detail: '请在 Brave Search 控制台查看订阅用量和限额。',
    })
    return entries
}

function localTime(date) {
    return date.toLocaleString('sv-SE', { hour12: false })
}

// Reuse the desktop editor's private ACL and conditional atomic writes. A
// record belongs to one credential and endpoint, even if the tail is reused.
const fingerprint = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const validAmount = (currency, value) => ['CNY', 'USD'].includes(currency) &&
    typeof value === 'string' && /^-?\d{1,12}(?:\.\d{1,8})?$/.test(value)

function recordState(directory, { key, item, context }) {
    const file = join(directory, 'api-balances', item.id + '.env')
    const { values, revision } = readDashboardEnv(file)
    const account = fingerprint(item.id, context, key)
    const recordRevision = fingerprint(account, revision)
    const view = { ...item, recordRevision }
    const { ACCOUNT, CURRENCY, AMOUNT, RECORDED_AT } = values
    if (ACCOUNT === account && validAmount(CURRENCY, AMOUNT) && Number.isFinite(Date.parse(RECORDED_AT))) {
        Object.assign(view, { status: 'manual', currency: CURRENCY, value: AMOUNT,
            amount: CURRENCY + ' ' + AMOUNT, checkedAt: localTime(new Date(RECORDED_AT)) })
    }
    return { file, account, revision, view }
}

export class BalanceError extends Error {}

export function recordPanelBalance(directory, env, active, request) {
    const entry = inventory(env, active).find(({ item }) => item.id === request.id && item.canRecord)
    if (!entry) throw new BalanceError('该密钥不支持手动记录，请刷新余额。')
    const { value, currency } = request
    if (value !== '' && !validAmount(currency, value)) {
        throw new BalanceError('请选 CNY 或 USD，金额限 12 位整数和最多 8 位小数。')
    }
    const { file, account, revision, view } = recordState(directory, entry)
    if (view.recordRevision !== request.recordRevision) throw new BalanceError('密钥或余额记录已变更，请刷新余额。')
    if (value === '' && view.status !== 'manual') return { item: view }
    try {
        updateDashboardEnv(file, revision, value === ''
            ? { ACCOUNT: null, CURRENCY: null, AMOUNT: null, RECORDED_AT: null }
            : { ACCOUNT: account, CURRENCY: currency, AMOUNT: value, RECORDED_AT: new Date().toISOString() })
        return { item: recordState(directory, entry).view }
    } catch { throw new BalanceError('未能更新本机余额记录，请刷新余额后重试。') }
}

function deepSeekResult(body) {
    const rows = body?.balance_infos
    if (typeof body?.is_available !== 'boolean' || !Array.isArray(rows) || !rows.length ||
        new Set(rows.map(row => row.currency)).size !== rows.length) throw new Error()
    const amounts = []
    const details = []
    for (const row of rows) {
        const { currency, total_balance, granted_balance, topped_up_balance } = row
        if (!['CNY', 'USD'].includes(currency) ||
            ![total_balance, granted_balance, topped_up_balance].every(value =>
                typeof value === 'string' && /^-?\d{1,16}(?:\.\d{1,12})?$/.test(value))) throw new Error()
        amounts.push(currency + ' ' + total_balance)
        details.push('充值 ' + currency + ' ' + topped_up_balance + ' · 赠金 ' + currency + ' ' + granted_balance)
    }
    if (!body.is_available) details.push('当前余额不可用于 API 调用。')
    return { status: 'ok', amount: amounts.join('\n'), detail: details.join('\n') }
}

async function deepSeekBalance(key, fetchImpl) {
    // Never derive the request URL from a provider override or follow a redirect.
    try {
        const response = await fetchImpl('https://api.deepseek.com/user/balance', {
            method: 'GET', headers: { Authorization: 'Bearer ' + key },
            redirect: 'error', signal: AbortSignal.timeout(8000),
        })
        if (!response.ok) {
            const detail = [401, 403].includes(response.status) ? '请核对密钥和查询权限。'
                : response.status === 429 ? '查询过于频繁，请稍后刷新。' : '余额服务暂不可用，请稍后刷新。'
            return { status: 'error', detail }
        }
        try { return deepSeekResult(await response.json()) }
        catch { return { status: 'error', detail: '未能核实返回的余额，请在官方账单中查看。' } }
    } catch {
        return { status: 'error', detail: '余额查询超时或网络不可用，请稍后刷新。' }
    }
}

export async function panelBalances(env, active, { directory, fetchImpl = globalThis.fetch } = {}) {
    const items = await Promise.all(inventory(env, active).map(async entry => {
        const { key, item, query } = entry
        if (directory && item.canRecord) {
            try { return recordState(directory, entry).view }
            catch { return { ...item, canRecord: false, status: 'error', detail: '无法读取本机余额记录，请检查文件权限。' } }
        }
        if (!query) return item
        const result = await query(key, fetchImpl)
        return { ...item, ...result, checkedAt: localTime(new Date()) }
    }))
    return { items }
}
