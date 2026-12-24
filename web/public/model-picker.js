// Model credentials and endpoint selection stay on the host. This editor
// only submits a provider ID and model name for the current login.
export function createModelPicker({ byId, element, jsonRequest, getSession, busy, onChange, onExpired }) {
    const session = getSession()
    const get = name => byId('model-' + name)
    const panel = get('picker')
    const shortcut = get('open')
    const settings = byId('chat-settings')
    const provider = get('provider')
    const version = get('version')
    const custom = get('custom')
    const status = get('status')
    const find = id => session.agentChoices.find(choice => choice.id === id)
    const current = () => session === getSession() && session.authenticated && !session.remote
    let saving = false
    let revision = 0
    let feedback = ''
    let failed = false

    function label(value) {
        return value?.model ? [find(value.provider)?.name || value.provider, value.model].filter(Boolean).join(' · ') : '未配置'
    }

    function activeLabel() {
        return label({ provider: session.agentProvider, model: session.agentModel })
    }

    function option(value, text, disabled = false) {
        const node = element('option', '', text)
        node.value = value
        node.disabled = disabled
        return node
    }

    function render() {
        shortcut.hidden = panel.hidden = !current()
        if (panel.hidden) return
        const blocked = saving || busy()
        const enabled = find(provider.value)?.configured
        const model = version.value || custom.value.trim()
        const unchanged = provider.value === session.agentProvider && model === session.agentModel
        provider.disabled = blocked || !session.agentChoices.some(choice => choice.configured)
        version.disabled = blocked || !enabled
        get('custom-field').hidden = !enabled || Boolean(version.value)
        custom.disabled = version.disabled || Boolean(version.value)
        get('apply').disabled = version.disabled || unchanged || !model
        get('reset').disabled = blocked || !session.agentOverride
        get('scope').hidden = provider.disabled && !blocked
        const text = saving ? '正在切换…' : blocked ? '请在当前回复、录音或通话结束后切换。'
            : feedback || '电脑默认 · ' + label(session.agentDefault)
        status.classList.toggle('error', !blocked && failed)
        if (status.textContent !== text) status.textContent = text
    }

    function edit() {
        feedback = ''
        failed = false
        render()
    }

    function versions() {
        const choice = find(provider.value)
        const model = choice?.id === session.agentProvider ? session.agentModel : choice?.model
        const ids = new Set([model, choice?.model, ...(choice?.models || [])].filter(Boolean))
        version.replaceChildren(...Array.from(ids, id => option(id, id)), option('', '手动填写模型 ID'))
        version.value = model || ''
        custom.value = ''
        edit()
    }

    function reset() {
        const choices = session.agentChoices
        get('current').textContent = session.agentConfigured ? activeLabel() : '未配置'
        get('setup').hidden = choices.every(choice => choice.configured)
        provider.replaceChildren(...choices.map(({ id, name, configured }) =>
            option(id, configured ? name : name + '（未配置）', !configured)))
        provider.value = find(session.agentProvider)?.configured ? session.agentProvider :
            choices.find(choice => choice.configured)?.id || choices[0]?.id || ''
        versions()
    }

    // Session refreshes can finish after the POST or a newer event in another tab.
    function sync(result, expected = revision) {
        if (!current() || revision !== expected || typeof result?.agentConfigured !== 'boolean') return
        if (result.agentConfigured && (!result.agentProvider || !result.agentModel)) return
        if (result.sessionStamp && result.sessionStamp !== session.sessionStamp) return
        const changed = session.agentProvider !== result.agentProvider || session.agentModel !== result.agentModel ||
            session.agentOverride !== result.agentOverride || session.agentConfigured !== result.agentConfigured
        for (const key of ['agentProvider', 'agentModel', 'agentConfigured', 'agentOverride', 'callModel', 'omniConfigured']) {
            session[key] = result[key]
        }
        if (changed) {
            revision++
            reset()
        }
        return true
    }

    async function save(follow) {
        if (!current() || saving || busy() || get(follow ? 'reset' : 'apply').disabled) return
        const { sessionStamp } = session
        const selected = follow ? { provider: '', model: '' } :
            { provider: provider.value, model: version.value || custom.value.trim() }
        const started = ++revision
        saving = true
        onChange()
        try {
            const result = await jsonRequest('/api/chat/model', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionStamp, ...selected }), signal: AbortSignal.timeout(15000),
            })
            if (!current()) return
            if (started === revision && !sync(result, started)) throw new Error('未能确认模型，请刷新页面。')
            feedback = session.agentOverride ? '当前会话使用 ' + activeLabel() : '已恢复电脑默认 · ' + label(session.agentDefault)
            failed = false
        } catch (error) {
            if (!current()) return
            if (error.status === 401 || error.status === 423) return onExpired()
            feedback = error.status ? error.message : '未能确认当前模型，请刷新页面后再发消息。'
            failed = true
        } finally {
            saving = false
            if (current()) onChange()
        }
    }

    provider.addEventListener('change', versions)
    version.addEventListener('change', () => {
        edit()
        if (!version.value) custom.focus()
    })
    custom.addEventListener('input', edit)
    get('form').addEventListener('submit', event => { event.preventDefault(); void save(false) })
    get('reset').addEventListener('click', () => void save(true))
    shortcut.addEventListener('click', () => {
        if (!current() || settings.open) return
        render()
        panel.open = true
        settings.showModal()
        settings.scrollTop = 0
        if (!provider.disabled) provider.focus({ preventScroll: true })
    })
    settings.addEventListener('close', () => {
        panel.open = false
        if (current() && !saving) reset()
    })
    reset()
    return {
        render, sync, activeLabel,
        get revision() { return revision },
        get saving() { return saving },
    }
}
