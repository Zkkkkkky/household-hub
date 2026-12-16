import { passkeyRequest } from './remote.js'

function node(tag, value, className) {
    const el = document.createElement(tag)
    if (value) el.textContent = value
    if (className) el.className = className
    return el
}

function friendly(error) {
    if (error.name === 'NotAllowedError') return '验证已取消或超时，请重试。'
    if (error.name === 'InvalidStateError') return '这个账号已在本机保存通行密钥。'
    if (error.name === 'SecurityError') return '当前域名无法使用此通行密钥。'
    return error.message || '暂时无法完成操作，请稍后重试。'
}

export function createTrustedAccess({ byId, jsonRequest, session }) {
    const style = node('link')
    style.rel = 'stylesheet'
    style.href = '/trusted.css'
    document.head.append(style)
    const entry = node('button')
    entry.type = 'button'
    entry.id = 'trusted-entry'
    entry.setAttribute('aria-haspopup', 'dialog')
    byId('sign-in').before(entry)
    const dialog = node('dialog')
    dialog.id = 'trusted-dialog'
    dialog.setAttribute('aria-labelledby', 'trusted-title')
    const head = node('header')
    const title = node('h2')
    title.id = 'trusted-title'
    const close = node('button', '关闭')
    close.type = 'button'
    close.onclick = () => dialog.close()
    head.append(title, close)
    const note = node('p')
    note.setAttribute('role', 'status')
    const content = node('section')
    dialog.append(head, note, content)
    document.body.append(dialog)
    let epoch = 0
    let stamp = session()?.sessionStamp
    let busy = false
    const stampChanged = () => stamp !== session()?.sessionStamp
    function invalidate() {
        epoch++
        content.replaceChildren()
        content.inert = false
        note.textContent = ''
        busy = false
    }
    dialog.addEventListener('close', invalidate)

    function render() {
        const state = session()
        if (stampChanged()) {
            invalidate()
            dialog.close()
            stamp = state?.sessionStamp
        }
        entry.hidden = Boolean(!state || state.remote)
        entry.textContent = !state?.authenticated ? '通行密钥登录' :
            state.trusted?.deviceAuth === 'reconnect' ? '恢复设备授权' : '可信设备'
        entry.className = state?.authenticated ? 'trusted-manage' : 'button button-primary'
        if (state?.trusted?.restored) byId('connection-label').textContent = '管家已登录'
    }

    function post(path, data = {}) {
        if (stampChanged()) throw new Error('账号已切换，请刷新。')
        return jsonRequest('/api/trusted/' + path, {
            method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...data, sessionStamp: stamp }),
        })
    }

    async function run(action) {
        if (busy) return
        busy = true
        const current = epoch
        const active = () => current === epoch && !stampChanged() && dialog.open
        content.inert = true
        note.textContent = '正在处理…'
        try {
            await action(active)
        } catch (error) {
            if (active()) note.textContent = friendly(error)
        } finally {
            if (active()) {
                busy = false
                content.inert = false
            }
        }
    }

    function button(label, action, primary = false) {
        const el = node('button', label, primary ? 'button button-primary' : 'button button-secondary')
        el.type = 'button'
        el.onclick = () => run(action)
        return el
    }

    async function authenticate(active, token) {
        const result = await passkeyRequest(window, (path, data) => {
            if (!active()) throw new Error('页面状态已变化。')
            return post(path, data)
        }, token)
        if (!active()) return
        if (!result.ok) throw new Error('未能确认验证结果。')
        if (!token) return location.reload()
        await load(active, false, '已绑定。下次可用通行密钥登录管家。')
    }

    function authorize(action) {
        return async active => {
            const { url } = await post(action)
            if (active()) location.assign(url)
        }
    }

    async function load(active, admin = false, notice) {
        const data = await post(admin ? 'admin' : 'list')
        if (!active()) return
        const own = data.memberId.slice(0, 8)
        title.textContent = admin ? '家庭成员与设备' : '我的可信设备'
        note.textContent = notice || '我的成员编号 ' + own
        content.replaceChildren()
        if (data.pending && !admin) {
            content.append(node('p', '已核对家庭账号，请在本机创建通行密钥。仅在自己的设备上继续。'),
                button('创建通行密钥', check => authenticate(check, data.pending.id), true),
                button('取消绑定', async check => {
                    await post('cancel', { id: data.pending.id })
                    if (check()) await load(check)
                }))
        } else if (!admin && data.bindings.some(item => item.current && item.reconnect)) {
            content.append(node('p', '管家已登录。设备授权失效，请使用原 HA 账号重新授权。'),
                button('重新连接 Home Assistant', authorize('repair'), true))
        } else if (!admin) {
            content.append(node('p', '仅在个人设备上启用。请用同一家庭账号单独授权。绑定有效期为 ' +
                session().trusted.days + ' 天，退出本次登录不会解除绑定。'),
                button('授权并绑定此设备', authorize('start'), true))
        }
        if (data.bindings.length) content.append(node('h3', '通行密钥'))
        const format = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' })
        for (const item of data.bindings) {
            const row = node('div')
            const label = item.label + (item.current ? ' · 本次登录' : '')
            const subtitle = (admin ? item.memberId.slice(0, 8) + ' · ' : '') + format.format(item.expiresAt) + ' 到期'
            const text = node('span', label)
            text.append(node('small', subtitle))
            row.append(text, button('解除绑定', async check => {
                if (!window.confirm('解除 ' + label + ' 的绑定？同步该通行密钥的设备都将退出。')) {
                    note.textContent = '已取消。'
                    return
                }
                const result = await post('unlink', { ref: item.ref })
                if (result.signedOut) return location.reload()
                if (check()) await load(check, admin, '已解除绑定。')
            }))
            content.append(row)
        }
        if (admin) {
            content.append(node('h3', '成员权限'), node('p', '停用将结束该成员的全部登录，撤销家庭及远程绑定。重新启用后需要重新绑定。'))
            for (const member of data.members) {
                if (member.id === data.memberId) continue
                const row = node('div')
                const action = member.disabled ? '启用' : '停用'
                const memberLabel = '成员 ' + member.id.slice(0, 8)
                row.append(node('span', memberLabel), button(action, async check => {
                    if (!window.confirm('确定要' + action + memberLabel + '？')) {
                        note.textContent = '已取消。'
                        return
                    }
                    await post(member.disabled ? 'enable' : 'disable', { id: member.id })
                    if (check()) await load(check, true, '成员权限已更新。')
                }))
                content.append(row)
            }
        }
        content.append(button(admin ? '返回我的设备' : '管理家庭成员', check => load(check, !admin)))
    }

    async function open(error) {
        if (!dialog.open) dialog.showModal()
        title.textContent = '验证身份后继续'
        note.textContent = error || '通过面容、指纹或设备 PIN 验证通行密钥。'
        content.replaceChildren()
        if (!session()?.authenticated) {
            const fallback = node('a', '使用 Home Assistant 登录', 'button button-secondary')
            fallback.href = byId('sign-in').href
            content.append(button('使用通行密钥', check => authenticate(check), true), fallback)
            return
        }
        await run(check => load(check, false, error))
    }

    entry.onclick = () => open()
    render()
    return { render, open }
}
