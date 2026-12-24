// The dashboard authorizes the devices. The butler account selects the
// private assistant data behind that connection. No account secrets or
// preferences are copied into browser storage.
export function createAccount({ byId, jsonRequest, session, profile, onSwitch, onPreferenceError, phone }) {
    const get = id => byId('account-' + id)
    const dialog = get('dialog')
    const form = get('form')
    const name = get('name')
    const password = get('password')
    const old = get('old')
    const confirm = get('confirm')
    const stamp = session.sessionStamp
    const locked = profile.locked
    const appLogin = profile.appLogin
    const waiting = appLogin && appLogin !== 'ready'
    const current = profile.name || (profile.protected ? '管家账号' : profile.available ? '默认账号' : '临时对话')
    const canChangePassword = profile.protected && !locked && profile.secure && profile.available && !session.remote
    const initial = waiting || profile.setupRequired ? 'setup' : locked ? 'login' : profile.protected ? 'overview' : 'setup'
    get('brand').hidden = !appLogin
    let mode
    let busy = false
    let disposed = false
    let saving = Promise.resolve()

    function error(text = '') {
        get('error').textContent = text
        get('error').hidden = !text
    }

    function page(next) {
        mode = next
        form.reset()
        error()
        const login = mode === 'login'
        const overview = mode === 'overview'
        const change = mode === 'changePassword'
        const editable = login ? profile.secure && profile.available : change && canChangePassword
        get('title').textContent = login ? '登录管家账号' : change ? '修改密码' :
            appLogin === 'https' ? '请切换到 HTTPS' : appLogin === 'setup' ? '请先授权默认连接' :
            waiting ? '请先创建管家账号' : '管家账号'
        get('current').hidden = !profile.name || locked || (!change && !overview)
        get('current').textContent = locked ? '' : current
        get('close').hidden = locked
        get('exit').hidden = !locked || Boolean(appLogin)
        get('retry').hidden = profile.available && mode !== 'setup'
        get('lock').hidden = !overview
        get('password-change').hidden = !overview || !canChangePassword
        get('back').hidden = next === initial
        get('submit').hidden = form.hidden = !editable
        get('submit').textContent = change ? '保存新密码' : '登录'
        get('name-field').hidden = name.disabled = !login
        get('old-field').hidden = old.disabled = !change
        get('confirm-field').hidden = confirm.disabled = !change
        get('password-label').textContent = change ? '新密码（8–128 位）' : '密码'
        password.autocomplete = login ? 'current-password' : 'new-password'
        get('hint').textContent = appLogin === 'setup' ? '请在电脑控制后台打开「管家配置 → 账号中心 → 授权默认连接」。完成一次授权后，回到这里点「重新加载」。' :
            appLogin === 'https' ? '请安装家庭 CA 证书，点「切换连接」选择家中的 HTTPS 看板，再登录管家账号。' :
            appLogin === 'ready' ? '输入自己的账号和密码。忘记密码可在电脑控制后台的账号中心重置。' :
            !profile.available ? '暂时无法核实家庭成员身份，请重新加载。' :
            mode === 'setup' ? '请在电脑控制后台的「管家配置 → 账号中心」创建账号，再回到这里点「重新加载」登录。' :
            !profile.secure ? '请使用 HTTPS 或在看板电脑上通过 127.0.0.1 管理管家账号。' :
            login ? '输入自己的管家账号和密码，继续上次的对话。忘记密码可在电脑控制后台的账号中心重置。' :
            change ? '验证当前密码后设置新密码。原有聊天和记忆会保留。' :
            session.appSession ? '聊天记录、个人记忆和偏好跟随此账号。锁定后，下一位成员可用自己的管家账号登录。' :
            '聊天记录、个人记忆和偏好跟随此账号。切换会先锁定当前账号，设备授权保持不变。'
        if (editable && dialog.open) (change ? old : name).focus()
    }

    function open() {
        if (disposed || busy) return
        page(initial)
        if (!dialog.open) dialog.showModal()
        if (!form.hidden) name.focus()
    }

    function post(data) {
        return jsonRequest('/api/account', {
            method: 'POST', redirect: 'error', cache: 'no-store',
            signal: AbortSignal.timeout(15000),
            headers: { 'Content-Type': 'application/json', 'X-Dashboard-Session': stamp,
                ...(data.action !== 'preferences' && { 'X-Household-Account-Switch': '1' }) },
            body: JSON.stringify({ ...data, sessionStamp: stamp }),
        })
    }

    async function submit(action, fields = {}) {
        if (disposed || busy) return
        busy = true
        form.inert = get('actions').inert = get('close').disabled = true
        error()
        try {
            await saving
            if (disposed) return
            if (appLogin) {
                if (appLogin !== 'ready' || action !== 'login') return
                const result = await jsonRequest('/api/app/login', {
                    method: 'POST', redirect: 'error', cache: 'no-store',
                    signal: AbortSignal.timeout(15000),
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: fields.name, password: fields.password }),
                })
                if (result?.ok !== true) throw new Error('未能确认登录，请重试。')
            } else if (action === 'logout') {
                await jsonRequest('/api/logout', { method: 'POST', headers: { 'X-Dashboard-Session': stamp },
                    signal: AbortSignal.timeout(15000) })
            } else {
                const updated = await post({ action, ...fields })
                if (!updated?.sessionStamp || updated.sessionStamp === stamp) throw new Error('账号状态未更新，请刷新页面。')
            }
            if (!disposed && phone) await phone.forget()
            if (!disposed) onSwitch()
        } catch (failure) {
            if (disposed) return
            if (!appLogin && (failure.status === 401 || failure.status === 423)) {
                if (action === 'lock' || action === 'logout') await phone?.forget()
                return onSwitch()
            }
            if (appLogin && (failure.status === 409 || failure.status >= 500)) get('retry').hidden = false
            error(failure.message)
            password.value = old.value = confirm.value = ''
        } finally {
            busy = false
            form.inert = get('actions').inert = get('close').disabled = false
        }
    }

    function save(preferences) {
        if (disposed || busy || locked || !profile.available) return
        // Serialize quick toggles so an older request cannot overwrite the
        // most recent selection. Each write is a patch, not a full profile.
        saving = saving.then(async () => {
            if (disposed) return
            const updated = await post({ action: 'preferences', preferences })
            if (!disposed && updated?.sessionStamp !== stamp) onSwitch()
        }).catch(failure => {
            if (disposed) return
            if (failure.status === 401 || failure.status === 423) onSwitch()
            else onPreferenceError('偏好暂时只在本页生效，未能保存到管家账号。')
        })
    }

    form.addEventListener('submit', event => {
        event.preventDefault()
        if (form.hidden || (mode !== 'login' && mode !== 'changePassword')) return
        const username = name.value.normalize('NFKC').trim()
        if (mode !== 'changePassword' && !/^[\p{Script=Han}A-Za-z0-9 _-]{1,24}$/u.test(username)) {
            return error('账号名限 1 到 24 个中英文、数字、空格、下划线或短横线。')
        }
        // HTML maxlength counts UTF-16 units. The account service counts Unicode characters.
        for (const input of mode === 'changePassword' ? [old, password] : [password]) {
            const length = [...input.value].length
            if (!input.value.trim() || length < 8 || length > 128) return error('密码长度须为 8 到 128 个字符。')
        }
        if (mode !== 'login' && password.value !== confirm.value) return error('两次输入的密码不一致。')
        void submit(mode, {
            ...(mode === 'changePassword' ? { oldPassword: old.value } : { name: username }),
            password: password.value,
        })
    })
    dialog.addEventListener('cancel', event => { if (locked || busy) event.preventDefault() })
    dialog.addEventListener('close', () => { if (!dialog.open) form.reset() })
    get('close').addEventListener('click', () => dialog.close())
    get('exit').addEventListener('click', () => void submit('logout'))
    get('lock').addEventListener('click', () => void submit('lock'))
    if (canChangePassword) get('password-change').addEventListener('click', () => page('changePassword'))
    get('back').addEventListener('click', () => page(initial))
    get('retry').addEventListener('click', () => {
        if (!appLogin) history.replaceState(null, '', '#account')
        location.reload()
    })
    get('open').addEventListener('click', open)
    byId('chat-account-open').addEventListener('click', () => {
        byId('chat-settings').close()
        open()
    })
    get('open').hidden = byId('chat-account-open').hidden = locked
    get('open').title = '管家账号 · ' + current
    get('open').setAttribute('aria-label', get('open').title)
    get('label').textContent = profile.name || '管家账号'
    byId('chat-account-name').textContent = locked ? '' : current

    function reset() {
        disposed = true
        dialog.close()
        form.reset()
        get('open').hidden = byId('chat-account-open').hidden = true
        get('open').title = get('label').textContent = get('current').textContent = byId('chat-account-name').textContent = ''
        get('open').removeAttribute('aria-label')
        error()
    }
    return { open, reset, save, locked, name: profile.name, preferences: profile.preferences || {} }
}
