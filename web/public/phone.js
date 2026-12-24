// The Android bridge is available only in the selected HTTPS dashboard.
// Keep the ordinary session cookie HttpOnly. A signature can answer only the
// current server challenge, and the private key never leaves the phone.
const keyPattern = /^[A-Za-z0-9_-]{122}$/
const idPattern = /^[a-f0-9]{8}$/
const promptKey = 'household-phone-prompt'

function phoneBridge(page) {
    const bridge = page.HouseholdPhone
    let pending
    bridge.onmessage = event => {
        if (!pending || typeof event.data !== 'string' || event.data.length > 2048) return
        let reply
        try { reply = JSON.parse(event.data) } catch { return }
        if (reply?.id === pending.id) pending.finish(reply)
    }
    return (op, fields) => new Promise((resolve, reject) => {
        if (op === 'forget' && pending) pending.finish()
        if (pending) return reject(new Error())
        const id = page.crypto.randomUUID()
        const timer = page.setTimeout(() => finish(), op === 'forget' ? 2000 : 8000)
        function finish(reply) {
            page.clearTimeout(timer)
            pending = null
            if (reply?.ok === true) resolve(reply)
            else reject(new Error())
        }
        pending = { id, finish }
        try { bridge.postMessage(JSON.stringify({ id, op, ...fields })) }
        catch { finish() }
    })
}

export function createPhoneLogin({ byId, jsonRequest, getSessionStamp, signOut, page = window }) {
    if (page.top !== page || !page.isSecureContext || page.location.protocol !== 'https:' ||
        page.location.pathname !== '/' || /^(#pair=|#app-login=)/.test(page.location.hash) ||
        !page.navigator.userAgent.split(/\s+/).includes('HouseholdPhone/1') ||
        typeof page.HouseholdPhone?.postMessage !== 'function' || !page.crypto?.randomUUID) return

    const native = phoneBridge(page)
    const get = name => byId('phone-' + name)
    const dialog = get('dialog')
    let session, stamp, scope, committing
    let keyStatus = ''
    let busy = false, attempted = false, retry = false
    const current = () => stamp && stamp === getSessionStamp()

    // The native listener accepts foreground work only. SSE may have
    // reloaded the page while the Activity was stopped.
    function foreground() {
        return new Promise(resolve => {
            function visible() {
                if (page.document.hidden) return
                page.document.removeEventListener('visibilitychange', visible)
                resolve()
            }
            page.document.addEventListener('visibilitychange', visible)
        })
    }

    function post(path, fields, sessionStamp) {
        return jsonRequest('/api/phone/' + path, {
            method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
            headers: { 'Content-Type': 'application/json', ...(sessionStamp && { 'X-Dashboard-Session': sessionStamp }) },
            body: JSON.stringify({ ...fields, sessionStamp }), signal: AbortSignal.timeout(15000),
        })
    }

    async function exchange(publicKey, device, renew = true) {
        const enrolling = device !== undefined
        const login = enrolling ? stamp : undefined
        const valid = () => enrolling ? current() && login === stamp : !getSessionStamp()
        if (!valid() || !keyPattern.test(publicKey) || (enrolling && !device)) throw new Error()
        const { challenge } = await post('options', { action: enrolling ? 'enroll' : 'resume', publicKey, device }, login)
        if (page.document?.hidden) await foreground()
        if (!valid() || !/^household-phone-v1\.[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Error()
        const { signature } = await native('sign', { publicKey, challenge })
        if (!valid() || !/^[A-Za-z0-9_-]{88,96}$/.test(signature)) throw new Error()
        let result
        try {
            result = await post('verify', { challenge, signature }, login)
        } catch (error) {
            // Returning from the background can outlive a one-minute ticket.
            if (error.status === 410 && renew && valid()) return exchange(publicKey, device, false)
            // A dropped response can follow a committed enrollment. Re-read
            // only this login before deciding whether to activate its key.
            if (!enrolling || !valid() || error.status < 500) throw error
            const check = await jsonRequest('/api/session', { cache: 'no-store', signal: AbortSignal.timeout(10000) })
            if (!valid() || !check?.authenticated || check.sessionStamp !== login || check.trustedPhonePublicKey !== publicKey ||
                !idPattern.test(check.trustedPhoneId)) throw error
            return check.trustedPhoneId
        }
        if (!valid() || !result?.ok || !idPattern.test(result.trustedPhoneId)) throw new Error()
        return result.trustedPhoneId
    }

    async function forget() {
        retry = false
        stamp = undefined
        try { page.sessionStorage.removeItem(promptKey) } catch {}
        // Explicit logout, lock or account replacement also revokes the
        // server record. A failed bridge cannot resurrect that authorization.
        await native('forget').catch(() => {})
    }

    async function resume(guest) {
        if (attempted || guest?.authenticated !== false || !guest.phoneLogin || getSessionStamp()) return guest
        attempted = true
        try {
            if (page.document?.hidden) {
                await foreground()
                if (getSessionStamp()) return guest
            }
            const { trusted, publicKey } = await native('status')
            if (!trusted) return guest
            let id
            try {
                id = await exchange(publicKey)
            } catch (error) {
                if (error.status === 403) {
                    await native('forget', { publicKey }).catch(() => {})
                    return guest
                }
                // Another login might have won the race. Only trust a fresh
                // session response and let the normal account gate check it.
                if (error.status !== 409) throw error
            }
            const fresh = await jsonRequest('/api/session', { cache: 'no-store', signal: AbortSignal.timeout(15000) })
            if (fresh?.authenticated && fresh.sessionStamp && Boolean(fresh.remote) === Boolean(guest.remote) &&
                (!id || (fresh.trustedPhoneId === id && fresh.trustedPhonePublicKey === publicKey))) return fresh
        } catch {
            // Transient network and keystore failures must not clear trust.
            retry = true
        }
        return guest
    }

    function render() {
        const trusted = idPattern.test(session?.trustedPhoneId)
        get('panel').hidden = !session
        get('open').hidden = trusted || !session?.phoneEnroll
        get('exit').hidden = !trusted
        get('status').textContent = !session ? '' : trusted ?
            scope + (keyStatus || '已保持登录') + ' · 编号 ' + session.trustedPhoneId + '。退出或锁定账号会取消信任。' :
            scope + '仅本次登录。' + (session.phoneEnroll ? '' : '如需保持登录，请退出后重新登录并设置信任。')
        const label = trusted ? '退出并取消此手机的信任' : '退出连接'
        byId('sign-out').setAttribute('aria-label', label)
        byId('sign-out').title = trusted ? label : ''
        byId('chat-sign-out').textContent = label
    }

    async function commit(publicKey) {
        const login = stamp
        if (page.document?.hidden) await foreground()
        if (!current() || login !== stamp || !keyPattern.test(publicKey)) throw new Error()
        try { await native('commit', { publicKey }) }
        catch {
            // A lost reply is harmless if the exact key is already active.
            if (page.document?.hidden) await foreground()
            if (!current() || login !== stamp) throw new Error()
            const status = await native('status')
            if (!status.trusted || status.publicKey !== publicKey) throw new Error()
        }
    }

    // A restart can interrupt enrollment after the server accepted the
    // signature. Reconcile once per authenticated page, never on each poll.
    async function reconcile(active) {
        const login = stamp
        session.trustedPhoneId = active.trustedPhoneId
        session.phoneEnroll = false
        dialog.close()
        keyStatus = '正在核对本机授权'
        render()
        let result = ''
        try { await commit(active.trustedPhonePublicKey) }
        catch { result = '未能确认本机密钥，请退出后重新登录并设置信任' }
        if (!current() || login !== stamp) return
        keyStatus = result
        render()
    }

    function open() {
        if (!current() || !session.phoneEnroll || session.trustedPhoneId || busy || dialog.open) return
        get('error').hidden = true
        get('accept').textContent = '信任并保持登录'
        dialog.showModal()
    }

    function sync(active) {
        if (!current() || stamp !== active.sessionStamp || busy || committing || session.trustedPhoneId) return
        if (idPattern.test(active.trustedPhoneId)) return reconcile(active)
        session.phoneEnroll = active.phoneEnroll
        if (!session.phoneEnroll) dialog.close()
        render()
    }

    function offer(active, name) {
        if (!active?.authenticated || !active.phoneLogin || !name || active.sessionStamp !== getSessionStamp()) return
        if (stamp === active.sessionStamp && session?.trustedPhoneId) return
        session = active
        stamp = active.sessionStamp
        scope = active.remote ? '公网入口' : '家庭入口'
        get('account').textContent = name + ' · ' + scope
        if (idPattern.test(active.trustedPhoneId)) return reconcile(active)
        render()
        if (!active.phoneEnroll || active.trustedPhoneId) return
        // Remember only that the prompt was shown in this tab, never its
        // account, session stamp, key, signature or the enrollment decision.
        try {
            if (page.sessionStorage.getItem(promptKey)) return
            page.sessionStorage.setItem(promptKey, '1')
        } catch {}
        open()
    }

    function reset() {
        session = stamp = committing = undefined
        keyStatus = ''
        dialog.close()
        get('account').textContent = ''
        render()
    }

    async function enroll(event) {
        if (!event.isTrusted || busy || !current() || !dialog.open) return
        busy = true
        const accept = get('accept'), skip = get('skip')
        accept.disabled = skip.disabled = get('error').hidden = true
        accept.textContent = '正在设置信任…'
        try {
            if (!committing) {
                const { publicKey, device } = await native('prepare')
                if (!current() || !device) throw new Error()
                const id = await exchange(publicKey, device)
                committing = { publicKey, id }
            }
            // Do not issue a second server registration on a lost native ACK.
            const { publicKey, id } = committing
            await commit(publicKey)
            if (!current()) return
            committing = undefined
            session.trustedPhoneId = id
            session.phoneEnroll = false
            render()
            dialog.close()
        } catch (error) {
            if (!current()) return
            if (error.status === 403) {
                session.phoneEnroll = false
                get('error').textContent = '本次验证已过期。请在下次登录时设置信任。'
                get('error').hidden = false
                accept.hidden = true
                render()
                return
            }
            get('error').textContent = committing
                ? '手机未能保存登录。请重试，或退出并取消这次授权。'
                : '暂时无法设置信任。可以重试，也可以仅本次登录。'
            get('error').hidden = false
            skip.textContent = committing ? '退出并取消信任' : '仅本次登录'
        } finally {
            busy = false
            accept.disabled = skip.disabled = false
            accept.textContent = get('error').hidden ? '信任并保持登录' : '重试'
        }
    }

    get('accept').addEventListener('click', enroll)
    get('skip').addEventListener('click', () => {
        if (!busy) committing ? signOut() : dialog.close()
    })
    dialog.addEventListener('cancel', event => { if (busy || committing) event.preventDefault() })
    get('open').addEventListener('click', open)
    get('exit').addEventListener('click', signOut)
    return { resume, offer, sync, forget, reset, retryOnConnect: () => retry }
}
