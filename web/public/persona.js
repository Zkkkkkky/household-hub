const keys = ['name', 'greeting', 'soul']

export function createPersona({ byId, jsonRequest, sessionStamp, onExpired, onSaved }) {
    const get = key => byId('persona-' + key)
    const dialog = get('dialog')
    const title = byId('agent-title')
    // The welcome element is detached while the thread is showing messages.
    const intro = byId('agent-intro')
    let saved
    let previousName
    let revision = 0
    let busy = false
    let conflict = false

    function render(persona) {
        const visible = Boolean(persona && sessionStamp())
        get('open').hidden = !visible
        title.textContent = visible ? persona.name : '管家对话'
        title.title = visible ? persona.name + ' · 管家对话' : ''
        intro.textContent = visible ? persona.greeting : '想了解家里的什么？'
    }

    function notice(key, message = '') {
        get(key).textContent = message
        get(key).hidden = !message
    }

    function dirty() {
        return saved?.isAdmin && keys.some(key => saved[key] !== get(key).value.trim())
    }

    function controls() {
        const canEdit = saved?.isAdmin === true
        get('actions').hidden = !canEdit
        get('fields').hidden = !saved
        get('reload').hidden = busy || (saved && !conflict)
        get('frequency').hidden = byId('proactive-open').hidden
        get('frequency').disabled = busy
        get('save').disabled = busy || conflict || !dirty()
        get('defaults').disabled = busy
        get('close').disabled = busy && Boolean(saved)
        for (const key of keys) get(key).readOnly = busy || !canEdit
    }

    function preview() {
        const name = get('name').value.trim()
        const greeting = get('greeting')
        if (name && previousName && name !== previousName && greeting.value.startsWith(previousName + '在！')) {
            const updated = name + greeting.value.slice(previousName.length)
            if (updated.length <= 80) greeting.value = updated
        }
        if (name) previousName = name
        get('preview-name').textContent = name || '管家昵称'
        get('preview-greeting').textContent = greeting.value.trim() || '这里会显示欢迎语'
        get('count').textContent = String(get('soul').value.length)
        controls()
    }

    function fill(values) {
        for (const key of keys) get(key).value = values?.[key] ?? ''
        previousName = get('name').value
        preview()
    }

    function clear() {
        revision++
        saved = null
        conflict = busy = false
        fill(null)
        get('access').textContent = ''
        for (const key of ['status', 'error', 'warning']) notice(key)
    }

    function reset() {
        if (dialog.open) dialog.close()
        clear()
        render(null)
    }

    function close() {
        if ((busy && saved) || (dirty() && !confirm('还有未保存的修改，放弃这些修改并关闭？'))) return false
        dialog.close()
        clear()
        return true
    }

    async function request(changes) {
        const stamp = sessionStamp()
        if (!stamp || busy) return
        const current = ++revision
        busy = true
        controls()
        notice('error')
        notice('status', changes ? '正在保存…' : '正在读取人格设定…')
        try {
            const result = await jsonRequest('/api/persona', changes && {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionStamp: stamp, version: saved.version, ...changes }),
            })
            if (current !== revision || stamp !== sessionStamp()) return
            if (result?.sessionStamp !== stamp) return onExpired()
            if (keys.some(key => typeof result[key] !== 'string')) throw new Error('人格设定不完整，请重新加载。')
            saved = result
            conflict = false
            fill(result)
            get('access').textContent = result.isAdmin ? '全家共用' : '仅管理员可编辑'
            notice('warning', result.warning)
            notice('status', changes ? '已保存。下条文字回复和下次通话会使用新设定。' : '')
            get('content').scrollTop = 0
            render(result)
            if (changes) onSaved({ name: result.name, greeting: result.greeting })
        } catch (error) {
            if (current !== revision || stamp !== sessionStamp()) return
            if (error.status === 401) return onExpired()
            if (error.status === 409) conflict = true
            if (error.status === 403 && saved) saved.isAdmin = false
            notice('status')
            notice('error', conflict ? '人格设定已在别处更新。请先复制想保留的修改，再重新加载。' : error.message)
        } finally {
            if (current === revision) {
                busy = false
                controls()
            }
        }
    }

    get('open').addEventListener('click', () => {
        if (!sessionStamp() || dialog.open) return
        clear()
        dialog.showModal()
        void request()
    })
    get('reload').addEventListener('click', () => {
        if (!dirty() || confirm('重新加载将覆盖当前草稿，继续吗？')) void request()
    })
    for (const key of keys) get(key).addEventListener('input', () => {
        if (busy || !saved?.isAdmin) return
        notice('status')
        if (!conflict) notice('error')
        preview()
    })
    get('defaults').addEventListener('click', () => {
        if (busy || !saved?.isAdmin || (dirty() && !confirm('用俏皮预设覆盖当前草稿？'))) return
        fill(saved.defaults)
        notice('status', dirty() ? '已填入俏皮预设，保存后生效。' : '当前已是俏皮预设。')
        if (!conflict) notice('error')
        get('content').scrollTop = 0
    })
    get('save').addEventListener('click', () => {
        if (busy || conflict || !dirty()) return
        const [name, greeting, soul] = keys.map(key => get(key).value.trim())
        if (!/^[\p{L}\p{N}][\p{L}\p{N} ·_-]*$/u.test(name) || name.length > 16) {
            notice('error', '昵称限 1 到 16 字，以文字或数字开头，可含空格、间隔号、下划线和短横线。')
            return get('name').focus()
        }
        if (!greeting || greeting.length > 80 || /[\r\n\t]/.test(greeting)) {
            notice('error', '请填写 1 到 80 字的单行欢迎语。')
            return get('greeting').focus()
        }
        if (!soul || soul.length > 1500) {
            notice('error', '请填写 1 到 1,500 字的性格与说话方式。')
            return get('soul').focus()
        }
        void request({ name, greeting, soul })
    })
    get('close').addEventListener('click', close)
    dialog.addEventListener('cancel', event => {
        event.preventDefault()
        close()
    })
    get('frequency').addEventListener('click', () => {
        if (!close()) return
        byId('proactive-open').click()
        byId('proactive-frequency').focus()
    })

    return { render, reset }
}
