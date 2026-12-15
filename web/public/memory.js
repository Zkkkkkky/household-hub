const categories = {
    preference: '个人偏好', device_note: '设备备注', family: '家庭知识', rule: '家庭规则',
    schedule: '日程安排', incident: '历史事件', temporary: '临时记忆', summary: '对话摘要', habit: '生活习惯',
}
const sources = {
    manual: '手动添加', chat: '用户对话', auto: '自动提取', summary: '自动摘要', import: '备份导入', legacy: '旧版记忆',
    voice: '实时通话', habit: '习惯学习',
}
const explanation = '更新内容或删除记忆时，管家会清理相关来源对话和自动摘要。'
const maxBytes = 4 * 1024 * 1024

function localDateTime(iso) {
    if (!iso) return ''
    const date = new Date(iso)
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

// Only portable data belongs in a backup. Never export login markers or internal IDs.
function backupItem({ key, value, scope, category, status, pinned, importance, expiresAt }) {
    return { key, value, scope, category, status, pinned, importance, expiresAt }
}

function download(memories) {
    const file = new Blob([JSON.stringify({ version: 1, memories })], { type: 'application/json' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(file)
    link.download = '家庭管家记忆-' + new Date().toISOString().slice(0, 10) + '.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

export function createMemoryCenter({ byId, element, jsonRequest, formatTime, sessionStamp, onExpired, onChanged, onVoiceMemory }) {
    const get = name => byId('memory-' + name)
    const panel = byId('memory')
    const tabs = [...get('tabs').querySelectorAll('[data-filter]')]
    const editor = get('editor')
    const list = get('list')
    const empty = get('empty')
    const search = get('search')
    const auto = get('auto')
    const settings = {
        autoRemember: auto, voiceMemory: get('voice'),
        habitLearning: get('habits'), householdLearning: get('household'),
    }
    const status = get('status')
    const refresh = get('refresh')
    let data = null
    let editing = null
    let filter = 'all'
    let revision = 0
    let busy = false

    for (const [value, text] of Object.entries(categories)) {
        for (const field of ['category', 'kind']) {
            const option = element('option', null, text)
            option.value = value
            get(field).append(option)
        }
    }

    function showEmpty(title, detail) {
        empty.querySelector('h2').textContent = title
        empty.querySelector('p').textContent = detail
        empty.hidden = false
    }

    function error(message) {
        const node = get(editor.open ? 'form-error' : 'error')
        node.textContent = message
        node.hidden = !message
    }

    function closeEditor() {
        if (editor.open) editor.close()
        editing = null
        get('form').reset()
        get('form-error').textContent = ''
        get('form-error').hidden = true
    }

    function clearFilters() {
        filter = 'all'
        search.value = get('scope').value = get('category').value = ''
    }

    function lock(value) {
        busy = value
        panel.inert = value
        panel.setAttribute('aria-busy', String(value))
        get('save').disabled = get('cancel').disabled = value
    }

    function applySettings() {
        for (const [key, control] of Object.entries(settings)) control.checked = data?.[key] === true
        get('family-settings').hidden = data?.isAdmin !== true
        settings.householdLearning.disabled = !data?.isAdmin
        const labels = [
            settings.voiceMemory.checked ? '通话记忆可选' : '通话仅用共享记忆',
            settings.habitLearning.checked ? '个人习惯学习中' : '个人习惯已关闭',
        ]
        let readiness = ''
        if (data?.isAdmin) {
            const configured = data.householdLearningConfigured === true
            const ready = configured && data.householdLearningReady === true
            if (!configured) readiness = '后台巡检未配置。请设置 HOUSEHOLD_HA_DAEMON_TOKEN 并重启看板。'
            else if (!ready) readiness = '正在等待后台连接或设备快照，就绪后才能学习家庭习惯。'
            else readiness = '后台巡检已就绪。'
            if (!settings.householdLearning.checked) labels.push('家庭习惯已关闭')
            else if (!configured) labels.push('家庭习惯待配置')
            else labels.push(ready ? '家庭习惯学习中' : '家庭习惯等待后台就绪')
        }
        const householdStatus = get('household-status')
        if (householdStatus.textContent !== readiness) householdStatus.textContent = readiness
        get('settings-summary').textContent = data ? labels.join(' · ') : ''
    }

    function reset(message) {
        revision++
        data = null
        closeEditor()
        lock(false)
        clearFilters()
        list.replaceChildren()
        get('controls').hidden = refresh.hidden = true
        get('file').value = ''
        get('settings').open = false
        applySettings()
        status.textContent = ''
        error('')
        showEmpty('记忆中心', message || '连接 Home Assistant 后即可查看和管理自己的记忆。')
    }

    function updateHint() {
        const shared = get('visibility').value === 'household'
        const temporary = get('kind').value === 'temporary'
        get('expiry').required = temporary
        get('expiry-label').textContent = temporary ? '到期时间（必填）' : '到期时间（可选）'
        get('hint').textContent = (shared ? '家庭成员都能看到这条记忆。' : '只有当前 Home Assistant 账号可见。') +
            (editing ? explanation : '保存记忆不会自动执行设备操作。')
    }

    function edit(item) {
        editing = item
        get('title').textContent = item ? '编辑记忆' : '添加记忆'
        get('key').value = item?.key ?? ''
        get('value').value = item?.value ?? ''
        get('kind').value = item?.category ?? 'preference'
        get('visibility').value = item?.scope ?? 'personal'
        get('visibility').disabled = Boolean(item) || !data.isAdmin
        get('importance').value = item?.importance ?? 3
        get('pinned').checked = Boolean(item?.pinned)
        get('expiry').value = localDateTime(item?.expiresAt)
        updateHint()
        editor.showModal()
        get('key').focus()
    }

    function card(item) {
        const node = element('article', 'memory-card')
        const badges = element('div', 'memory-badges')
        const pending = item.status === 'pending'
        badges.append(
            element('span', 'memory-kind', categories[item.category] || '其他'),
            element('span', null, item.scope === 'household' ? '家庭共享' : '仅自己'),
        )
        if (pending) badges.append(element('span', 'memory-pending', '待确认'))
        if (item.pinned) badges.append(element('span', 'memory-fixed', '已固定'))
        const meta = element('div', 'memory-meta')
        const info = [
            sources[item.source] || '本机记忆',
            '重要程度 ' + item.importance + '/5',
            '创建于 ' + formatTime(item.createdAt),
        ]
        if (item.updatedAt && item.updatedAt !== item.createdAt) info.push('更新于 ' + formatTime(item.updatedAt))
        if (item.expiresAt) info.push(formatTime(item.expiresAt) + ' 到期')
        if (item.category === 'habit') {
            if (item.evidenceCount > 0) info.push('已观察 ' + item.evidenceCount + ' 次')
            if (item.lastSeenAt) info.push('最近一次 ' + formatTime(item.lastSeenAt))
        }
        if ((pending || item.source === 'habit') && Number.isFinite(item.confidence)) {
            info.push('可信度 ' + Math.round(100 * item.confidence) + '%')
        }
        if (!item.editable) info.push('仅管理员可编辑')
        meta.append(...info.map(text => element('span', null, text)))
        node.append(badges, element('h2', null, item.key), element('p', null, item.value), meta)
        if (!item.editable) return node

        const actions = element('div', 'memory-actions')
        function button(label, callback, extra = '') {
            const control = element('button', 'memory-action ' + extra, label)
            control.type = 'button'
            control.setAttribute('aria-label', label + '「' + item.key + '」')
            control.addEventListener('click', callback)
            actions.append(control)
        }
        const id = item.id
        if (pending) {
            button('确认', () => {
                const previous = data.memories.find(other => other.status === 'confirmed' &&
                    other.scope === item.scope && other.key === item.key)
                const prompt = previous ? '确认用这条记忆替换「' + previous.value + '」？\n' + explanation
                    : item.scope === 'household' ? '确认后全家成员都能使用这条记忆。确认共享吗？' : ''
                if (prompt && !confirm(prompt)) return
                void save({ action: 'confirm', id }, '已确认，管家可以使用这条记忆。')
            }, 'memory-action-confirm')
            button('忽略', () => {
                const detail = item.source === 'habit' ? '？' : '并清理对应的来源对话和自动摘要？'
                if (confirm('忽略「' + item.key + '」' + detail)) {
                    void save({ action: 'ignore', id }, '已忽略这条候选记忆。')
                }
            })
        } else {
            button(item.pinned ? '取消固定' : '固定', () => save({ action: 'pin', id, pinned: !item.pinned }))
        }
        button('编辑', () => edit(item))
        button('删除', () => {
            const target = item.scope === 'household' ? '家庭共享记忆' : '个人记忆'
            if (confirm('删除' + target + '「' + item.key + '」？\n' + explanation)) {
                void save({ action: 'delete', id }, '已删除记忆。')
            }
        }, 'memory-action-danger')
        node.append(actions)
        return node
    }

    function render(message = '') {
        if (!data) return
        const all = data.memories
        const groups = { all, pending: all.filter(item => item.status === 'pending'), pinned: all.filter(item => item.pinned) }
        if (filter === 'pending' && !groups.pending.length) filter = 'all'
        for (const tab of tabs) {
            tab.hidden = tab.dataset.filter === 'pending' && !groups.pending.length
            tab.setAttribute('aria-pressed', String(tab.dataset.filter === filter))
            tab.querySelector('span').textContent = groups[tab.dataset.filter].length
        }
        const q = search.value.trim().toLowerCase()
        const scope = get('scope').value
        const category = get('category').value
        const items = groups[filter].filter(item => (!scope || item.scope === scope) && (!category || item.category === category) &&
            (!q || [item.key, item.value, categories[item.category], sources[item.source]].some(value => value?.toLowerCase().includes(q))))
        list.replaceChildren(...items.map(card))
        empty.hidden = true
        if (!items.length) {
            if (!all.length) showEmpty('还没有记忆', auto.checked
                ? '聊天时说一句「我平时喜欢喝温水」，管家就会记住，不用逐条确认。'
                : '可以开启自动记忆，或点「添加记忆」手动记录偏好。')
            else if (q || scope || category) showEmpty('没有匹配的记忆', '换个关键词或调整筛选条件。')
            else showEmpty('还没有固定记忆', '在记忆卡片上点「固定」，方便以后查找。')
        }
        const hint = filter === 'pending' ? '确认后管家才会使用这些记忆。'
            : !auto.checked ? '已关闭自动记忆，仍可手动添加或说「请记住」。'
                : settings.voiceMemory.checked ? '文字聊天中的偏好会自动保存。已授权的本人通话中提到的偏好，挂断后保存。'
                    : '管家会自动记住你在文字聊天中明确说出的偏好。'
        status.textContent = message || '共 ' + items.length + ' 条 · ' + hint
    }

    function validSession(result) {
        if (result?.sessionStamp && result.sessionStamp === sessionStamp()) return true
        onExpired()
        return false
    }

    async function load(message = '') {
        if (panel.hidden || busy || editor.open) return
        const current = ++revision
        lock(true)
        error('')
        empty.hidden = true
        refresh.hidden = false
        status.textContent = '正在读取记忆…'
        try {
            const next = await jsonRequest('/api/memories')
            if (current !== revision || !validSession(next)) return
            if (!next.memberAvailable) {
                reset('无法确认当前家庭成员。请检查 Home Assistant 连接后重试。')
                refresh.hidden = false
                return
            }
            if (!Array.isArray(next.memories)) throw new Error('记忆格式无效。')
            data = next
            get('controls').hidden = false
            applySettings()
            onVoiceMemory?.(settings.voiceMemory.checked)
            render(message)
        } catch (err) {
            if (current !== revision) return
            if (err.status === 401) return onExpired()
            reset('请检查连接后刷新。')
            refresh.hidden = false
            error('无法读取记忆。' + err.message)
        } finally {
            if (current === revision) lock(false)
        }
    }

    async function save(payload, message) {
        if (busy || !data) return
        const current = ++revision
        const stamp = sessionStamp()
        lock(true)
        error('')
        try {
            const result = await jsonRequest('/api/memories', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...payload, sessionStamp: stamp }),
            })
            if (stamp !== sessionStamp()) return
            if (!result?.ok) throw new Error('保存失败，请重试。')
            if (typeof payload.voiceMemory === 'boolean') onVoiceMemory?.(payload.voiceMemory)
            if (['update', 'delete', 'confirm', 'ignore', 'import'].includes(payload.action)) onChanged()
            if (current !== revision) return
            closeEditor()
            if (payload.action === 'create' || payload.action === 'import') clearFilters()
            if (payload.action === 'import') message = '已导入 ' + result.imported + ' 条，跳过 ' + result.skipped + ' 条。'
            lock(false)
            await load(message)
        } catch (err) {
            if (current !== revision) return
            if (err.status === 401) return onExpired()
            applySettings()
            error(err.message)
        } finally {
            if (current === revision) lock(false)
        }
    }

    async function exportMemories() {
        if (busy || !data || !confirm('将所有可编辑的记忆导出为明文 JSON 文件，包含待确认的记忆。请妥善保管备份。')) return
        const current = revision
        try {
            const next = await jsonRequest('/api/memories?export=1')
            if (current !== revision || !validSession(next)) return
            if (!next.memberAvailable) return reset('无法确认当前家庭成员。')
            const memories = next.memories.filter(item => item.editable).map(backupItem)
                .sort((a, b) => Number(a.status === 'pending') - Number(b.status === 'pending'))
            if (!memories.length) return error('没有可导出的记忆。')
            error('')
            download(memories)
            status.textContent = '已导出 ' + memories.length + ' 条记忆。'
        } catch (err) {
            if (current !== revision) return
            if (err.status === 401) return onExpired()
            error('导出失败，请重试。')
        }
    }

    async function importMemories(file) {
        if (!file || !data || busy) return
        const current = revision
        try {
            if (file.size > maxBytes) return error('备份文件不能超过 4 MiB。')
            const backup = JSON.parse(await file.text())
            if (current !== revision) return
            if (backup?.version !== 1 || !Array.isArray(backup.memories)) throw new Error()
            const memories = backup.memories.map(backupItem)
            if (!memories.length || memories.length > 2000) return error('每次可导入 1 至 2000 条记忆。')
            const shared = memories.filter(item => item.scope === 'household').length
            if (shared && !data.isAdmin) return error('此备份包含家庭共享记忆，仅管理员可导入。')
            const privacy = shared ? '其中 ' + shared + ' 条将向全家共享。' : ''
            if (confirm('将 ' + memories.length + ' 条记忆导入当前账号？' + privacy + '范围和标题相同的记忆会跳过。')) {
                await save({ action: 'import', memories })
            }
        } catch {
            if (current === revision) error('请使用记忆中心导出的 JSON 备份文件。')
        }
    }

    get('form').addEventListener('submit', event => {
        event.preventDefault()
        const expiry = get('expiry').value
        const memory = {
            key: get('key').value.trim(), value: get('value').value.trim(),
            category: get('kind').value, scope: get('visibility').value,
            importance: Number(get('importance').value), pinned: get('pinned').checked,
            expiresAt: expiry === localDateTime(editing?.expiresAt) ? editing?.expiresAt ?? null
                : expiry ? new Date(expiry).toISOString() : null,
        }
        if (!memory.key || !memory.value) return error('标题和内容不能为空。')
        if (expiry && Date.parse(memory.expiresAt) <= Date.now()) return error('请选择将来的时间。')
        void save({ action: editing ? 'update' : 'create', id: editing?.id, memory }, '记忆已保存。')
    })
    editor.addEventListener('cancel', event => {
        event.preventDefault()
        if (!busy) closeEditor()
    })
    get('visibility').addEventListener('change', updateHint)
    get('kind').addEventListener('change', updateHint)
    get('cancel').addEventListener('click', closeEditor)
    get('add').addEventListener('click', () => edit(null))
    get('export').addEventListener('click', exportMemories)
    get('import').addEventListener('click', () => get('file').click())
    get('file').addEventListener('change', event => {
        void importMemories(event.target.files[0])
        event.target.value = ''
    })
    for (const [key, control] of Object.entries(settings)) {
        control.addEventListener('change', () => {
            if (!data || busy || control.disabled) return
            if (!control.checked && (key === 'habitLearning' || key === 'householdLearning')) {
                const scope = key === 'habitLearning' ? '个人' : '家庭'
                if (!confirm('关闭' + scope + '习惯学习并清除对应的学习样本和候选习惯？已确认的记忆会保留。')) {
                    applySettings()
                    return
                }
            }
            void save({ action: 'settings', [key]: control.checked }, '记忆设置已更新。')
        })
    }
    for (const tab of tabs) {
        tab.addEventListener('click', () => {
            filter = tab.dataset.filter
            render()
        })
    }
    for (const field of ['scope', 'category', 'search']) get(field).addEventListener('input', () => render())
    refresh.addEventListener('click', () => load())
    return { load, reset }
}
