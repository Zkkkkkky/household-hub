// Native JSON helpers are unavailable on some mobile browsers with passkey support.
function bytes(value) {
    return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), ch => ch.charCodeAt(0))
}

function encoded(buffer) {
    return btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function publicKeyOptions(api, options, registering) {
    if (registering && api.parseCreationOptionsFromJSON) return api.parseCreationOptionsFromJSON(options)
    if (!registering && api.parseRequestOptionsFromJSON) return api.parseRequestOptionsFromJSON(options)
    const result = { ...options, challenge: bytes(options.challenge) }
    if (registering) result.user = { ...options.user, id: bytes(options.user.id) }
    const list = registering ? 'excludeCredentials' : 'allowCredentials'
    if (options[list]) result[list] = options[list].map(item => ({ ...item, id: bytes(item.id) }))
    return result
}

function credentialJSON(credential) {
    if (credential.toJSON) return credential.toJSON()
    const { response } = credential
    const data = { clientDataJSON: encoded(response.clientDataJSON) }
    if (response.attestationObject) {
        data.attestationObject = encoded(response.attestationObject)
        data.transports = response.getTransports?.()
    } else {
        data.authenticatorData = encoded(response.authenticatorData)
        data.signature = encoded(response.signature)
        if (response.userHandle) data.userHandle = encoded(response.userHandle)
    }
    return {
        type: credential.type, id: credential.id, rawId: encoded(credential.rawId),
        response: data, clientExtensionResults: credential.getClientExtensionResults(),
        authenticatorAttachment: credential.authenticatorAttachment || undefined,
    }
}

export function consumePairToken(page) {
    if (!page.location.hash.startsWith('#pair=')) return ''
    const token = new URLSearchParams(page.location.hash.slice(1)).get('pair')
    page.history.replaceState(null, '', page.location.pathname + page.location.search)
    return token
}

export async function passkeyRequest(page, post, token) {
    const api = page.PublicKeyCredential
    const credentials = page.navigator.credentials
    if (!page.isSecureContext || !api || !credentials) {
        if (page.navigator.userAgent?.includes('HouseholdAndroid/1')) {
            throw new Error('请更新 Android System WebView，并核对管家的 HTTPS 域名和 APK 签名指纹。')
        }
        throw new Error('请使用支持通行密钥的系统浏览器打开家庭管家的 HTTPS 网址。')
    }
    const action = token ? 'register' : 'login'
    const { options, challengeId } = await post(action + '/options', token ? { token } : {})
    const publicKey = publicKeyOptions(api, options, Boolean(token))
    const credential = token ? await credentials.create({ publicKey }) : await credentials.get({ publicKey })
    if (!credential) throw new Error('未收到通行密钥，请重试。')
    return post(action + '/verify', { challengeId, credential: credentialJSON(credential) })
}

function message(error) {
    if (error.name === 'NotAllowedError') return '验证已取消或超时。请检查通行密钥是否可用，再重试。'
    if (error.name === 'InvalidStateError') return '此设备已保存该通行密钥，请检查绑定状态。'
    if (error.name === 'SecurityError') return '通行密钥与当前网址不匹配，请检查家庭管家域名。'
    return error.message || '操作未完成，请稍后重试。'
}

export function createRemoteAccess({ byId, jsonRequest, sessionStamp, onExpired, signOut, page = window }) {
    const get = id => byId('remote-' + id)
    const post = (path, data) => jsonRequest('/api/remote/' + path, {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
    })
    const entry = get('entry')
    const authenticate = get('authenticate')
    const dialog = get('dialog')
    let token = consumePairToken(page)
    let pending
    let revision = 0
    let poll

    function notice(id, text = '') {
        get(id).textContent = text
        get(id).hidden = !text
    }

    function showEntry(error, signedIn = false) {
        authenticate.disabled = false
        authenticate.hidden = false
        if (signedIn) {
            get('title').textContent = '切换远程账号'
            get('instructions').textContent = '当前浏览器已登录。若要继续配对，请先退出当前账号。'
            authenticate.textContent = '退出并继续配对'
            get('help').hidden = true
            get('back').hidden = false
            get('back').textContent = '取消并返回'
            return
        }
        get('title').textContent = token ? '创建通行密钥' : '远程登录'
        get('instructions').textContent = token ?
            '请确认配对由你本人在家中发起。完成验证后，还需回到原页面确认。' :
            '使用手机或电脑保存的通行密钥，通过指纹、面容或设备 PIN 验证身份。'
        authenticate.textContent = token ? '创建通行密钥' : '使用通行密钥登录'
        get('back').hidden = !token
        get('back').textContent = '返回登录'
        get('help').hidden = Boolean(token)
        notice('phone-code')
        notice('error', error)
    }

    authenticate.addEventListener('click', async () => {
        if (authenticate.disabled || entry.hidden) return
        authenticate.disabled = get('back').disabled = true
        notice('error')
        try {
            if (sessionStamp()) {
                await signOut()
                if (sessionStamp()) notice('error', '退出未完成，请稍后重试。')
                return
            }
            const result = await passkeyRequest(page, post, token)
            if (token && result?.code) {
                token = ''
                get('title').textContent = '核对校验码'
                get('instructions').textContent = '请回到家中发起配对的页面，核对两端校验码并确认绑定，再在这里登录。'
                notice('phone-code', result.code)
                authenticate.textContent = '已在家中确认，登录'
                get('back').hidden = true
            } else if (!token && result?.ok) {
                page.location.reload()
            } else {
                notice('error', '暂时无法确认验证结果，请稍后重试。')
            }
        } catch (error) {
            if (token) {
                // A registration challenge is single-use, even if the user closed the system prompt.
                token = ''
                authenticate.hidden = true
                notice('error', page.navigator.userAgent?.includes('HouseholdAndroid/1')
                    ? '注册未完成。请核对手机的通行密钥服务和公网域名关联，在家中取消本次配对并重新授权。'
                    : '未完成注册。请使用支持通行密钥的系统浏览器，在家中取消本次配对并重新授权。')
            } else {
                notice('error', message(error))
            }
        } finally {
            authenticate.disabled = get('back').disabled = false
        }
    })
    get('back').addEventListener('click', () => {
        token = ''
        if (sessionStamp()) page.location.reload()
        else showEntry()
    })

    function clearPairing() {
        page.clearTimeout(poll)
        pending = null
        get('pending').hidden = true
        get('link').value = ''
        get('visit').removeAttribute('href')
        notice('local-code')
    }

    function close() {
        revision++
        clearPairing()
        get('new').hidden = get('existing').hidden = true
        get('bindings').replaceChildren()
        notice('account')
        notice('status')
        notice('setup-error')
    }

    function bindingRow(binding) {
        const row = page.document.createElement('li')
        const unlink = page.document.createElement('button')
        const label = (binding.label || binding.id.slice(-6)) + '（' + new Date(binding.createdAt).toLocaleString('zh-CN') + '）'
        unlink.type = 'button'
        unlink.className = 'remote-unlink'
        unlink.textContent = '解绑'
        unlink.setAttribute('aria-label', '解绑 ' + label)
        unlink.addEventListener('click', () => {
            if (page.confirm('确认解绑 ' + label + ' 的通行密钥？使用它登录的远程连接会立即断开。')) {
                void change('unlink', { id: binding.id }, '已解除绑定。')
            }
        })
        row.append(label, unlink)
        return row
    }

    function displayBindings({ memberName, origin, bindings, pending: next }) {
        const previous = pending
        notice('account', [memberName, origin].filter(Boolean).join(' · '))
        get('bindings').replaceChildren(...bindings.map(bindingRow))
        get('existing').hidden = !bindings.length
        get('new').hidden = Boolean(next)
        if (!next) {
            if (previous) notice('status', '配对已结束。如未完成绑定，请重新授权。')
            clearPairing()
            return
        }
        if (next.pairingId !== previous?.pairingId || next.code !== previous?.code) {
            clearPairing()
            get('share').hidden = Boolean(next.code)
            get('check').hidden = !next.code
            if (next.code) {
                notice('local-code', next.code)
                notice('status', '手机已注册，请核对校验码。')
            } else {
                const link = new URL(next.link)
                if (link.protocol !== 'https:' || link.href !== origin + '/#pair=' + next.pairingId) {
                    throw new Error('配对网址无效，请检查远程访问设置。')
                }
                get('link').value = link.href
                get('visit').href = link.href
                notice('status', '正在等待手机注册。')
            }
            get('deadline').textContent = '配对有效至 ' + new Date(next.expiresAt).toLocaleTimeString('zh-CN')
            pending = next
            get('pending').hidden = false
        }
        const delay = next.code ? Math.max(3000, next.expiresAt - Date.now() + 1000) : 2500
        poll = page.setTimeout(refresh, delay)
    }

    function setBusy(busy) {
        for (const node of dialog.querySelectorAll('button:not(#remote-close)')) node.disabled = busy
    }

    async function refresh() {
        const current = ++revision
        page.clearTimeout(poll)
        try {
            const data = await jsonRequest('/api/remote/bindings')
            if (current !== revision || !dialog.open) return
            displayBindings(data)
        } catch (error) {
            if (current !== revision || !dialog.open) return
            if (error.status === 401) return onExpired()
            notice('setup-error', message(error))
        }
    }

    async function change(path, fields = {}, success) {
        const stamp = sessionStamp()
        if (!stamp || !dialog.open) return
        const current = ++revision
        page.clearTimeout(poll)
        setBusy(true)
        notice('setup-error')
        try {
            const result = await post(path, { ...fields, sessionStamp: stamp })
            if (current !== revision || !dialog.open || stamp !== sessionStamp()) return
            if (path === 'start' && result?.url) {
                page.location.assign(result.url)
                return
            }
            if (!result?.ok) throw new Error('操作状态未知，请重新检查。')
            clearPairing()
            notice('status', success)
        } catch (error) {
            if (current !== revision || !dialog.open) return
            if (error.status === 401) return onExpired()
            notice('setup-error', message(error))
        } finally {
            if (current === revision) setBusy(false)
        }
        await refresh()
    }

    function open(error = '') {
        if (!sessionStamp() || get('open').hidden) return
        byId('chat-settings').close()
        dialog.showModal()
        setBusy(false)
        notice('setup-error', error)
        void refresh()
    }

    get('open').addEventListener('click', () => open())
    get('chat-open').addEventListener('click', () => open())
    get('close').addEventListener('click', () => dialog.close())
    dialog.addEventListener('close', close)
    get('refresh').addEventListener('click', () => {
        notice('setup-error')
        void refresh()
    })
    get('start').addEventListener('click', () => void change('start'))
    get('confirm').addEventListener('click', () => {
        if (pending?.code) void change('confirm', { pairingId: pending.pairingId, code: pending.code }, '已绑定。请在手机上登录。')
    })
    get('cancel').addEventListener('click', () => {
        if (pending) void change('cancel', { pairingId: pending.pairingId }, '已取消配对。')
    })
    get('copy').addEventListener('click', async () => {
        const link = get('link').value
        if (!link) return
        try {
            await page.navigator.clipboard.writeText(link)
            if (get('link').value === link) notice('status', '链接已复制，请在自己的手机上打开。')
        } catch {
            if (get('link').value !== link) return
            get('link').select()
            notice('status', '请手动复制上方链接。')
        }
    })

    function render(session, error) {
        const remote = Boolean(session?.remote)
        const login = remote && (!session.authenticated || Boolean(token))
        page.document.body.classList.toggle('remote', remote)
        byId('dashboard').hidden = login
        if (login && (entry.hidden || entry.dataset.signedIn !== String(session.authenticated))) {
            entry.dataset.signedIn = String(session.authenticated)
            showEntry(error, session.authenticated)
        }
        entry.hidden = !login
        const allowSetup = !remote && session?.remoteSetup && session.authenticated
        get('open').hidden = get('chat-open').hidden = !allowSetup
        if (!allowSetup && dialog.open) dialog.close()
    }

    return { render, open }
}
