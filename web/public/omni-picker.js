const preference = 'household.omni.voice'
const hint = '点音色名称即可选用。新音色用于语音回复和下次实时通话。'

function element(tag, className, text) {
    const node = document.createElement(tag)
    node.className = className
    if (text) node.textContent = text
    return node
}

export function createOmniPicker({ byId, voices, defaultVoice, beforePreview, onChange, accountVoice, onSelect }) {
    const dialog = byId('omni-dialog')
    const choose = byId('omni-choose')
    const name = byId('omni-voice-name')
    const preview = byId('omni-preview')
    const search = byId('omni-search')
    const list = byId('omni-list')
    const status = byId('omni-picker-status')
    const preset = voices.find(v => v.id === defaultVoice) ?? { id: null, name: '默认音色', style: '看板设置' }
    let selected = preset
    let notice = ''
    let playing = null
    try {
        // Old dashboards have no account API. Never import an unowned
        // browser-wide preference into a managed account.
        const saved = onSelect ? accountVoice : localStorage.getItem(preference)
        selected = voices.find(v => v.id === saved) ?? preset
    } catch { /* Storage may be disabled. Keep the selection for this page. */ }

    function announce(text) {
        if (dialog.open) {
            status.textContent = text || hint
        } else if (notice !== text) {
            notice = text
            onChange()
        }
    }

    function playLabel(button, voice, active) {
        button.setAttribute('aria-pressed', String(active))
        button.setAttribute('aria-label', (active ? '停止试听' : '试听') + voice.name)
        button.textContent = active ? '停止' : '试听'
    }

    function stopSample(message = '') {
        if (playing) {
            const { player, button, voice } = playing
            playing = null
            player.pause()
            player.removeAttribute('src')
            player.load()
            playLabel(button, voice, false)
        }
        announce(message)
    }

    function playSample(button, voice) {
        const same = playing?.button === button
        stopSample()
        if (same || !voice.id) return
        beforePreview()
        const player = new Audio()
        playing = { player, button, voice }
        playLabel(button, voice, true)
        announce('正在加载' + voice.name + '的样音…')
        // Ignore late playback events when the user has switched to a different sample.
        const done = (message = '') => {
            if (playing?.player === player) stopSample(message)
        }
        player.onended = () => done()
        player.onplaying = () => {
            if (playing?.player === player) announce('正在试听 · ' + voice.name)
        }
        player.onerror = () => done('样音暂时无法播放，请稍后重试。')
        player.src = '/api/voice/preview?' + new URLSearchParams({ voice: voice.id })
        player.play().catch(() => done('未能播放，请再点一次试听。'))
    }

    function displaySelection() {
        name.textContent = selected.name
        choose.setAttribute('aria-label', '选择回复音色，当前为' + selected.name)
        if (preview) {
            preview.disabled = !selected.id
            playLabel(preview, selected, false)
        }
    }

    function select(voice) {
        stopSample()
        selected = voice
        try {
            if (onSelect) onSelect(voice === preset ? '' : voice.id)
            else if (voice === preset) localStorage.removeItem(preference)
            else localStorage.setItem(preference, voice.id)
        } catch { /* The current page still uses the selected voice. */ }
        displaySelection()
        dialog.close()
    }

    function row(voice) {
        const item = element('div', 'omni-option')
        const pick = element('button', 'omni-pick')
        pick.type = 'button'
        pick.setAttribute('aria-pressed', String(voice === selected))
        pick.setAttribute('aria-label', '使用' + voice.name + '，' + voice.style)
        const text = element('span', 'omni-description')
        text.append(element('strong', '', voice.name), element('small', '', voice.style + (voice.id ? ' · ' + voice.id : '')))
        pick.append(text, element('span', 'omni-use', voice === selected ? '已选' : '使用'))
        pick.addEventListener('click', () => select(voice))
        item.append(pick)
        if (voice.id) {
            const button = element('button', 'omni-play')
            button.type = 'button'
            playLabel(button, voice, false)
            button.addEventListener('click', () => playSample(button, voice))
            item.append(button)
        }
        return item
    }

    function fillList() {
        stopSample()
        const query = search.value.trim().toLowerCase()
        const groups = new Map()
        for (const voice of new Set([selected, preset, ...voices])) {
            const group = voice === selected ? '当前音色' : voice === preset ? '看板默认' : voice.group
            if (query && ![voice.name, voice.id, voice.style, voice.group, group].join(' ').toLowerCase().includes(query)) continue
            if (!groups.has(group)) groups.set(group, [])
            groups.get(group).push(voice)
        }
        const rows = document.createDocumentFragment()
        for (const [group, entries] of groups) {
            rows.append(element('h3', '', group))
            for (const voice of entries) rows.append(row(voice))
        }
        if (!groups.size) rows.append(element('p', 'omni-empty', '没找到匹配的音色，试试“四川”或“温柔”。'))
        list.replaceChildren(rows)
        list.scrollTop = 0
    }

    function stop() {
        stopSample()
        if (dialog.open) dialog.close()
    }

    choose.addEventListener('click', () => {
        stopSample()
        search.value = ''
        dialog.showModal()
        fillList()
    })
    preview?.addEventListener('click', () => playSample(preview, selected))
    byId('omni-dismiss').addEventListener('click', stop)
    search.addEventListener('input', fillList)
    dialog.addEventListener('close', () => { if (!dialog.open) stopSample() })
    dialog.addEventListener('click', event => {
        if (event.target === dialog) stop()
    })
    displaySelection()
    byId('omni-choice').hidden = false
    return {
        stop,
        reset() {
            stop()
            selected = preset
            search.value = ''
            list.replaceChildren()
            displaySelection()
        },
        get notice() { return notice },
        get voice() { return selected.id },
    }
}
