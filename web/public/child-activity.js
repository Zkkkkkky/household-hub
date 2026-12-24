import { cameraChatAccess } from './camera-ptz.js'

const endpoint = '/api/direct/tplink/activity'
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

// Reminders are private to the login that enabled them. Keep the latest
// summary out of the shared patrol list, chat history and browser storage.
export function createChildActivity({ byId, session, busy, ask, manage, jsonRequest, onExpired, onUnavailable, onVisionDenied }) {
    const device = byId('child-activity')
    const view = byId('child-ask')
    const toggle = byId('child-toggle')
    const consent = byId('child-consent')
    const confirm = byId('child-confirm')
    const stop = byId('child-stop')
    const chat = byId('child-chat')
    const link = byId('child-manage')
    const latest = byId('child-latest')
    const notice = byId('child-notice')
    let saving
    let confirming
    let revision = 0

    function current() {
        const login = session()
        const status = login?.childActivity
        return login?.authenticated && login.sessionStamp && !login.remote && login.tplinkCamera === true && login.tplinkVision === true &&
            status?.sessionStamp === login.sessionStamp && ['manual', 'ask-auto'].includes(status.mode) ? login : null
    }

    function feedback(text = '') {
        notice.hidden = !text
        notice.textContent = text
    }

    function render() {
        const login = current()
        const status = login?.childActivity
        const { read, minutes } = cameraChatAccess(login)
        const enabled = status?.enabled === true
        const automatic = status?.mode === 'ask-auto'
        const last = status?.last
        const at = Date.parse(last?.at)
        const summary = last?.text && Number.isFinite(at)
            ? clock.format(at) + ' · ' + (last.error ? '识别提示' : '小朋友') + ' · ' + last.text : ''
        if (!login) {
            saving = confirming = null
            feedback()
        }
        if (enabled || !automatic || confirming?.login !== login || confirming?.minutes !== status?.minutes) confirming = null
        device.hidden = !login
        view.disabled = !read || busy()
        toggle.hidden = !automatic || Boolean(confirming)
        toggle.disabled = stop.disabled = Boolean(saving) || (!enabled && !status?.configured)
        toggle.textContent = enabled ? '停止自动提醒' : '开启自动提醒'
        consent.hidden = !confirming
        byId('child-frequency').textContent = enabled ? '每 ' + status.minutes + ' 分钟检查一次' : ''
        const privacy = read
            ? '看图时画面发给阿里云千问，观察文字交给当前对话模型推理，两个模型都可能按次计费。管家不保存图片。' +
                (minutes ? '本次会话内存中的摘要保留 ' + minutes + ' 分钟，可继续追问。' : '本轮结束后不保留观察摘要。')
            : '对话看图暂不可用。请检查对话模型、百炼配置和管家摄像头工具权限。'
        byId('child-privacy').textContent = login ? privacy : ''
        latest.hidden = !summary
        latest.textContent = summary
        chat.hidden = !login || (!read && !enabled && !summary && !notice.textContent)
        chat.toggleAttribute('data-reminder', Boolean(summary))
        link.hidden = enabled
        stop.hidden = !enabled
        const hint = read ? '管家可按需查看或对照摄像头，画面发给千问，按次计费。' +
            (minutes ? minutes + ' 分钟内可追问。' : '') : ''
        const message = !login ? '' : notice.textContent || summary || (enabled ? '已开启小朋友提醒，正在查看双摄…' : hint)
        const text = byId('child-chat-text')
        if (text.textContent !== message) text.textContent = message
    }

    function accept(status) {
        const login = current()
        if (!login || login.sessionStamp !== status?.sessionStamp) return
        if (status.tplinkCamera === false) return onUnavailable()
        if (status.tplinkVision === false) return onVisionDenied()
        if (!['manual', 'ask-auto'].includes(status.mode)) return
        revision++
        login.childActivity = status
        feedback()
        render()
    }

    async function change(enabled) {
        const login = current()
        if (!login || saving) return
        const before = login.childActivity
        if (enabled && (confirming?.login !== login || confirming.minutes !== before.minutes ||
            before.mode !== 'ask-auto' || !before.configured)) return
        confirming = null
        const write = enabled !== undefined
        const request = ++revision
        if (write) {
            saving = login
            feedback(enabled ? '正在开启提醒…' : '正在停止提醒…')
            render()
        }
        try {
            const status = await jsonRequest(endpoint, write ? {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled, confirmed: true, sessionStamp: login.sessionStamp }),
            } : undefined)
            // A newer event may arrive before the request finishes.
            if (request === revision && login === current() && (write || login.childActivity === before)) accept(status)
        } catch (error) {
            if (request !== revision || login !== current()) return
            if (error.status === 401) return onExpired()
            if (error.status === 403) return onVisionDenied()
            if (error.status === 404) return onUnavailable()
            if (write) feedback('未能确认提醒状态，请刷新后核对。')
        } finally {
            if (write && saving === login) {
                saving = null
                render()
            }
        }
    }

    view.addEventListener('click', () => {
        const login = current()
        if (cameraChatAccess(login).read && !busy()) ask('请看看 TP-LINK 双摄，小朋友在做什么？')
    })
    link.addEventListener('click', () => { if (current()) manage() })
    stop.addEventListener('click', () => { if (current()?.childActivity.enabled) void change(false) })
    toggle.addEventListener('click', () => {
        const login = current()
        if (!login || saving || login.childActivity.mode !== 'ask-auto') return
        const { configured, enabled, minutes } = login.childActivity
        if (enabled) return void change(false)
        if (!configured) return
        confirming = { login, minutes }
        feedback()
        byId('child-consent-copy').textContent = '立即查看一次，此后每 ' + minutes +
            ' 分钟将双摄拼图发给阿里云千问，按调用计费。首次检查和活动变化会在设备页、对话页提醒你。' +
            '关闭页面仍会继续，直到手动停止、退出登录、登录过期或看板重启。'
        render()
        byId('child-cancel').focus()
    })
    byId('child-cancel').addEventListener('click', () => {
        confirming = null
        render()
        toggle.focus()
    })
    confirm.addEventListener('click', () => void change(true))
    return { render, accept, refresh: () => change() }
}
