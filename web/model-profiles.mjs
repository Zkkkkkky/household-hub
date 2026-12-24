import { providerDefaults, resolveAgentConfig } from './agent.mjs'
import { HomeAssistantError } from './network/ha-client.mjs'

export const providerLabels = {
    deepseek: 'DeepSeek', openai: 'OpenAI', 'openai-responses': 'OpenAI Responses',
    anthropic: 'Anthropic', google: 'Google Gemini', ollama: 'Ollama', custom: '自定义接口',
}

// Suggestions are examples, not an entitlement check or an exhaustive list.
// Keep the existing first-time preset. Terra and Luna need Responses for
// tool calling across both of the dashboard's thinking settings.
const openAI = [
    'gpt-5.4-mini', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol',
    'gpt-5.5', 'gpt-5.4', 'gpt-5.4-nano', 'gpt-5-mini', 'gpt-4.1-mini',
]
const suggestions = {
    deepseek: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash'],
    openai: openAI, 'openai-responses': [...openAI, 'gpt-6.1-terra', 'gpt-6-luna'],
    anthropic: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
    google: ['gemini-flash-latest', 'gemini-pro-latest', 'gemini-2.5-flash'],
    ollama: ['qwen3:8b', 'qwen3:14b', 'llama3.1:8b'],
}

export function modelSuggestions(provider) {
    return Object.hasOwn(suggestions, provider) ? [...suggestions[provider]] : []
}

export function validModelId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.@+:/-]{0,159}$/.test(value) &&
        value.split('/').every(part => part && part !== '.' && part !== '..')
}

// Only inactive profiles live under these keys. Switch the legacy default and
// its saved profiles in the same atomic dashboard.env edit.
export function profileKeys(provider) {
    if (!Object.hasOwn(providerLabels, provider)) throw new Error('未知的模型服务商。')
    const prefix = 'HOUSEHOLD_LLM_' + provider.toUpperCase().replaceAll('-', '_') + '_'
    return { api: prefix + 'API', baseUrl: prefix + 'BASE_URL', model: prefix + 'MODEL', apiKey: prefix + 'API_KEY' }
}

export function profileEdits(provider, config) {
    return Object.fromEntries(Object.entries(profileKeys(provider)).map(([name, key]) => [key, config?.[name] || null]))
}

export function savedProfile(env, provider) {
    if (!Object.hasOwn(providerLabels, provider)) return null
    const keys = profileKeys(provider)
    const api = env[keys.api]?.trim()
    const baseUrl = env[keys.baseUrl]?.trim()
    const model = env[keys.model]?.trim()
    const apiKey = env[keys.apiKey]?.trim() || ''
    if (!api || !baseUrl || !validModelId(model) || /\s/.test(apiKey)) return null
    try {
        const normalized = resolveAgentConfig({ HOUSEHOLD_AGENT_PROVIDER: provider, HOUSEHOLD_AGENT_MODEL: model,
            HOUSEHOLD_AGENT_API: api, HOUSEHOLD_AGENT_BASE_URL: baseUrl, HOUSEHOLD_AGENT_API_KEY: 'validation' })
        return { api: normalized.api, baseUrl: normalized.baseUrl, model, apiKey }
    } catch { return null }
}

// The session retains just the user's selection. Endpoints, protocols and keys
// always come from the server's launch configuration, never an HTTP payload.
export function createModelProfiles(env = process.env) {
    const profiles = new Map()
    const provider = (env.HOUSEHOLD_AGENT_PROVIDER?.trim() || 'deepseek').toLowerCase()
    const active = provider === 'gemini' ? 'google' : provider
    let current = null
    try { current = resolveAgentConfig(env) } catch { /* Leave other providers and the device view usable. */ }
    const choices = Object.entries(providerLabels).map(([id, name]) => {
        const profile = id === active ? current : savedProfile(env, id)
        if (profile?.apiKey) profiles.set(id, { ...profile, provider: id })
        const examples = modelSuggestions(id)
        const model = profile?.model || (id === active && env.HOUSEHOLD_AGENT_MODEL?.trim()) ||
            examples[0] || (id === 'custom' ? '' : providerDefaults[id].model)
        return { id, name, model, configured: profiles.has(id), models: [...new Set([model, ...examples].filter(Boolean))] }
    })
    const metadata = {
        agentChoices: choices, agentDefault: current ? { provider: current.provider, model: current.model } : null,
    }

    function resolve(selection) {
        if (!selection) return current
        const { provider, model } = selection
        const profile = profiles.get(provider)
        if (!profile) throw new HomeAssistantError('请先在电脑的「管家配置 → 对话模型」配置该厂商。', 403)
        if (!validModelId(model)) throw new HomeAssistantError('请填写有效的模型 ID，最多 160 个字符。', 400)
        return { ...profile, model }
    }
    function select(input) {
        if (!input || typeof input.provider !== 'string' || typeof input.model !== 'string' ||
            Object.keys(input).some(key => !['sessionStamp', 'provider', 'model'].includes(key))) {
            throw new HomeAssistantError('模型选择参数无效。', 400)
        }
        if (!input.provider && !input.model) return null
        const selection = { provider: input.provider, model: input.model }
        resolve(selection)
        return selection
    }
    return { metadata, resolve, select }
}
