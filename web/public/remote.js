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

// This reports WebView capability only. It cannot check a saved key or the
// app/domain association. Keep the result on screen and never gate a retry on it.
async function androidLoginError(page, canUseBrowser) {
    const major = page.navigator.userAgent.match(/\bChrome\/(\d{1,4})(?=\.|\s|$)/)?.[1]
    const engine = major ? 'WebView ' + major : 'WebView'
    const api = page.PublicKeyCredential
    let status = '状态未知'
    if (typeof api.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
        let timer
        try {
            const available = await Promise.race([
                api.isUserVerifyingPlatformAuthenticatorAvailable(),
                new Promise(resolve => { timer = page.setTimeout(resolve, 1000) }),
            ])
            if (typeof available === 'boolean') status = available ? '可用' : '不可用'
        } catch {
            // A failed capability check must not replace the sign-in error.
        } finally {
            if (timer !== undefined) page.clearTimeout(timer)
        }
    }
    const action = canUseBrowser
        ? '请点下方「用系统浏览器验证」，无需解绑。' : '可先用配对时的浏览器访问，无需解绑。'
    return 'Android 未能读取通行密钥。' + action +
        '（' + engine + ' · 本机验证器' + status + '）'
}

export async function passkeyRequest(page, post, token, canUseBrowser = false) {
    const api = page.PublicKeyCredential
    const credentials = page.navigator.credentials
    if (!page.isSecureContext || !api || !credentials) {
        if (canUseBrowser) throw new Error('当前 WebView 无法使用通行密钥，请点下方「用系统浏览器验证」。')
        if (page.navigator.userAgent?.includes('HouseholdAndroid/1')) {
            throw new Error('请更新 Android System WebView，并核对管家的 HTTPS 域名和 APK 签名指纹。')
        }
        throw new Error('请使用支持通行密钥的系统浏览器打开家庭管家的 HTTPS 网址。')
    }
    const action = token ? 'register' : 'login'
    const { options, challengeId } = await post(action + '/options', token ? { token } : {})
    const publicKey = publicKeyOptions(api, options, Boolean(token))
    let credential
    try {
        credential = token ? await credentials.create({ publicKey }) : await credentials.get({ publicKey })
    } catch (error) {
        // WebView reports several provider and association failures with the same
        // DOMException. Do not tell an already paired member to replace the key.
        if (!token && (error?.name === 'NotReadableError' || error?.name === 'UnknownError')) {
            throw new Error(page.navigator.userAgent?.includes('HouseholdAndroid/1')
                ? await androidLoginError(page, canUseBrowser)
                : '浏览器未能读取通行密钥。请检查密码管理器是否可用，再用保存通行密钥的浏览器重试。')
        }
        throw error
    }
    if (!credential) throw new Error('未收到通行密钥，请重试。')
    return post(action + '/verify', { challengeId, credential: credentialJSON(credential) })
}

function message(error) {
    if (error.name === 'NotAllowedError') return '验证已取消或超时。请检查通行密钥是否可用，再重试。'
    if (error.name === 'InvalidStateError') return '此设备已保存该通行密钥，请检查绑定状态。'
    if (error.name === 'SecurityError') return '通行密钥与当前网址不匹配，请检查家庭管家域名。'
    return error.message || '操作未完成，请稍后重试。'
}

const appToken = /^[A-Za-z0-9_-]{43}$/

// Presentation only. The server independently checks the entry, browser and
// account before issuing or accepting a trusted-computer cookie.
function computerBrowser(page) {
    const { userAgent = '', userAgentData, maxTouchPoints } = page.navigator
    return Boolean(userAgent) && page.top === page && page.isSecureContext && page.location.protocol === 'https:' &&
        !userAgentData?.mobile && !/Android|Mobile|iPhone|iPad|iPod|Tablet|HouseholdBrowserLogin/i.test(userAgent) &&
        !(/Macintosh/i.test(userAgent) && maxTouchPoints > 1)
}

// The browser signs a fresh challenge. It neither receives an App session
// nor uses an existing browser session as proof of identity.
export function showBrowserApproval({ byId, jsonRequest, fragment, page = window }) {
    const get = id => byId('remote-' + id)
    const confirm = get('authenticate')
    const back = get('return')
    const alternate = get('alternate')
    const [state, challenge, extra] = fragment.slice('#app-login='.length).split('.')
    let expiry, done = false
    get('entry').hidden = false
    get('help').hidden = true
    page.document.body.classList.toggle('remote', true)

    function finish() {
        done = true
        page.clearTimeout(expiry)
        for (const link of [back, alternate]) {
            link.hidden = true
            link.removeAttribute('href')
        }
        get('phone-code').hidden = confirm.hidden = get('error').hidden = true
        get('title').textContent = '验证已结束'
        get('instructions').textContent = '可关闭此页面。如需重新验证，请从手机上的家庭管家 App 发起。'
    }
    if (!page.isSecureContext || page.location.protocol !== 'https:' || page.location.pathname !== '/' ||
        page.top !== page || page.navigator.userAgent?.includes('HouseholdAndroid/1') ||
        extra !== undefined || !appToken.test(state) || !appToken.test(challenge)) return finish()

    get('title').textContent = '确认 App 登录'
    get('instructions').textContent = '仅当你刚在这台手机的家庭管家 App 发起登录，且网址和核对码都一致时，才继续验证。请勿转发链接。'
    get('phone-code').textContent = challenge.slice(0, 6)
    get('phone-code').hidden = false
    get('help').textContent = page.location.origin
    get('help').hidden = false
    confirm.hidden = false
    confirm.textContent = '核对无误，用通行密钥验证'
    page.addEventListener('pagehide', finish, { once: true })
    expiry = page.setTimeout(finish, 180_000)

    async function post(path, data) {
        if (done) throw new Error('验证已结束。')
        const begin = path === 'login/options'
        const payload = begin ? { state, challenge } : data
        const result = await jsonRequest('/api/remote/' + path, {
            method: 'POST', credentials: 'omit', redirect: 'error',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...payload, flow: 'browser' }),
        })
        if (done || (begin && (result?.flow !== 'browser' || result.options?.rpId !== page.location.hostname))) {
            throw new Error('无法确认登录来源，请从 App 重新发起。')
        }
        return result
    }
    confirm.addEventListener('click', async () => {
        if (done || confirm.disabled || confirm.hidden) return
        confirm.disabled = true
        get('error').hidden = true
        try {
            const result = await passkeyRequest(page, post, '')
            if (done) return
            if (result?.state !== state || typeof result.code !== 'string' || !appToken.test(result.code)) return finish()
            const target = 'login/' + state + '/' + result.code
            back.href = 'intent://' + target + '#Intent;scheme=cn.household.hub;package=cn.household.hub;end'
            alternate.href = 'cn.household.hub://' + target
            get('title').textContent = '本人验证通过'
            get('instructions').textContent = '请在 60 秒内返回原来的家庭管家 App 完成登录。若系统询问，请只选择家庭管家。'
            get('phone-code').hidden = confirm.hidden = true
            back.hidden = alternate.hidden = false
            page.clearTimeout(expiry)
            expiry = page.setTimeout(finish, 60_000)
        } catch (error) {
            if (done) return
            get('error').textContent = error.status === 403 ? '未能确认这次请求，请回到 App 重新发起。' : message(error)
            get('error').hidden = false
            confirm.disabled = false
        }
    })
}

export function createRemoteAccess({ byId, jsonRequest, sessionStamp, onExpired, signOut, forgetPhone, page = window }) {
    const get = id => byId('remote-' + id)
    const post = (path, data, signal) => jsonRequest('/api/remote/' + path, {
        method: 'POST', redirect: 'error',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
    })
    const entry = get('entry')
    const authenticate = get('authenticate')
    const trust = get('trust')
    const remember = get('remember')
    const computer = computerBrowser(page) && !page.location.hash.startsWith('#pair=') &&
        !page.location.hash.startsWith('#app-login=')
    let attempted = false
    let resumeNotice = ''
    const browser = get('browser')
    const supportsReturn = page.navigator.userAgent?.split(/\s+/).includes('HouseholdBrowserLogin/1') &&
        page.navigator.userAgent.includes('HouseholdAndroid/1') && page.isSecureContext
    let browserEnabled = false
    let waiting = false
    const dialog = get('dialog')
    let token = consumePairToken(page)
    let pending
    let revision = 0
    let poll

    function notice(id, text = '') {
        get(id).textContent = text
        get(id).hidden = !text
    }

    // Only the first anonymous session read may resume a remembered browser.
    // Never reload on failure, or feed the new session back into this exchange.
    async function resume(session) {
        if (!computer || attempted || token || !session.remote || session.authenticated !== false ||
            session.remoteResume !== true || sessionStamp()) return session
        attempted = true
        byId('dashboard').hidden = true
        entry.hidden = false
        authenticate.disabled = true
        get('title').textContent = '正在恢复登录'
        get('instructions').textContent = '正在核对此电脑的信任状态…'
        get('help').hidden = true
        try {
            const signal = AbortSignal.timeout(15000)
            let recheck
            try {
                const result = await post('login/verify', { flow: 'remembered' }, signal)
                recheck = result?.ok === true
            } catch (error) {
                // Another tab may have just exchanged the same cookie.
                recheck = error.status === 403 || error.status === 409
            }
            if (recheck) {
                const current = await jsonRequest('/api/session', { cache: 'no-store', signal })
                if (current?.remote === true && current.authenticated === true && current.sessionStamp) return current
            }
        } catch { /* Fall back to a new passkey challenge on explicit user action. */ }
        finally {
            entry.hidden = true
            authenticate.disabled = false
        }
        resumeNotice = '未能恢复此电脑的登录，请使用通行密钥重新验证。'
        return session
    }

    function showEntry(error, signedIn = false) {
        trust.hidden = !computer || signedIn || Boolean(token)
        remember.checked = false
        browser.hidden = !browserEnabled || signedIn || Boolean(token)
        if (!browser.hidden && (page.location.hash || page.location.search)) page.history.replaceState(null, '', '/')
        waiting = false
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
        notice('error', error || resumeNotice)
        resumeNotice = ''
    }

    // Android posts only to the saved HTTPS origin. Messages from other
    // windows and events constructed by the page must not start a login.
    if (supportsReturn) {
        browser.addEventListener('click', event => {
            if (!event.isTrusted || browser.hidden || entry.hidden || authenticate.disabled || sessionStamp()) {
                event.preventDefault()
                return
            }
            notice('error')
            waiting = true
        })
        page.addEventListener('message', async event => {
            if (!waiting || !event.isTrusted || event.source !== null || typeof event.data !== 'string' ||
                event.data.length > 512 || browser.hidden || entry.hidden || sessionStamp() || authenticate.disabled) return
            let data
            try { data = JSON.parse(event.data) } catch { return }
            if (data?.type !== 'household-browser-login') return
            const { state, code, verifier } = data
            if (![state, code, verifier].every(value => typeof value === 'string' && appToken.test(value))) return
            waiting = false
            authenticate.disabled = browser.hidden = true
            notice('error')
            try {
                const result = await post('login/verify', { flow: 'redeem', state, code, verifier })
                if (result?.ok) {
                    await forgetPhone?.()
                    return page.location.reload()
                }
            } catch { /* Do not display native messages or repeat an exchange. */ }
            notice('error', '未能完成登录。请在 App 重新发起浏览器验证，并在验证后一分钟内返回。')
            authenticate.disabled = browser.hidden = false
        })
    }

    authenticate.addEventListener('click', async () => {
        if (authenticate.disabled || entry.hidden) return
        waiting = false
        authenticate.disabled = get('back').disabled = remember.disabled = true
        notice('error')
        try {
            if (sessionStamp()) {
                await signOut()
                if (sessionStamp()) notice('error', '退出未完成，请稍后重试。')
                return
            }
            const optedIn = computer && !token && !trust.hidden && remember.checked
            const submit = (path, data) => post(path, optedIn && path === 'login/verify'
                ? { ...data, rememberComputer: true } : data)
            const result = await passkeyRequest(page, submit, token, !browser.hidden)
            if (token && result?.code) {
                token = ''
                get('title').textContent = '核对校验码'
                get('instructions').textContent = '请回到家中发起配对的页面，核对两端校验码并确认绑定，再在这里登录。'
                notice('phone-code', result.code)
                authenticate.textContent = '已在家中确认，登录'
                get('back').hidden = true
            } else if (!token && result?.ok) {
                await forgetPhone?.()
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
            authenticate.disabled = get('back').disabled = remember.disabled = false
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
                notice('status', '设备已注册，请核对校验码。')
            } else {
                const link = new URL(next.link)
                if (link.protocol !== 'https:' || link.href !== origin + '/#pair=' + next.pairingId) {
                    throw new Error('配对网址无效，请检查远程访问设置。')
                }
                get('link').value = link.href
                get('visit').href = link.href
                notice('status', '正在等待设备注册。')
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
        if (pending?.code) void change('confirm', { pairingId: pending.pairingId, code: pending.code }, '已绑定。请在配对设备上登录。')
    })
    get('cancel').addEventListener('click', () => {
        if (pending) void change('cancel', { pairingId: pending.pairingId }, '已取消配对。')
    })
    get('copy').addEventListener('click', async () => {
        const link = get('link').value
        if (!link) return
        try {
            await page.navigator.clipboard.writeText(link)
            if (get('link').value === link) notice('status', '链接已复制，请在自己的手机或电脑上打开。')
        } catch {
            if (get('link').value !== link) return
            get('link').select()
            notice('status', '请手动复制上方链接。')
        }
    })

    function trustedComputer(session) {
        return computer && !token && session?.remote && session.authenticated &&
            Number.isSafeInteger(session.trustedComputerUntil) && session.trustedComputerUntil > Date.now()
    }

    function showComputerTrust(session) {
        const trusted = trustedComputer(session)
        const id = session?.trustedComputerId
        const number = /^[0-9a-f]{8}$/i.test(id) ? '（编号 ' + id + '）' : ''
        notice('computer-status', trusted
            ? '此电脑受信任至 ' + new Date(session.trustedComputerUntil).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }) +
                number + '。退出登录或锁定账号会取消信任。' : '')
        const exit = trusted ? '退出并取消此电脑的信任' : '退出连接'
        byId('sign-out').title = trusted ? exit : ''
        byId('sign-out').setAttribute('aria-label', exit)
        byId('chat-sign-out').textContent = exit
    }

    function render(session, error) {
        const remote = Boolean(session?.remote)
        const login = remote && (!session.authenticated || Boolean(token))
        if (computer) showComputerTrust(session)
        browserEnabled = Boolean(login && supportsReturn && session.androidBrowserLogin && !session.authenticated)
        if (!browserEnabled) {
            browser.hidden = true
            waiting = false
        }
        page.document.body.classList.toggle('remote', remote)
        byId('dashboard').hidden = login
        if (login && (entry.hidden || entry.dataset.signedIn !== String(session.authenticated))) {
            entry.dataset.signedIn = String(session.authenticated)
            showEntry(error, session.authenticated)
        }
        entry.hidden = !login
        if (!login) {
            trust.hidden = true
            remember.checked = false
        }
        const allowSetup = !remote && session?.remoteSetup && session.authenticated
        get('open').hidden = get('chat-open').hidden = !allowSetup
        if (!allowSetup && dialog.open) dialog.close()
    }

    return { render, open, resume, trustedComputer }
}
