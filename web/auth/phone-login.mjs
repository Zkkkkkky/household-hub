import { verify } from 'node:crypto'
import { body, send } from '../network/http.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { cookie, nonce, sessionCookie, sessionLifetime } from './cookies.mjs'
import { requireSession } from './sessions.mjs'
import { trustDigest } from './device-trust.mjs'
import { phoneDenied, phonePublicKey } from './trusted-phones.mjs'

function phoneClient(request, site) {
    const markers = request.headers['user-agent']?.split(/\s+/)
    return site.secure && (site.remote || site.lan) &&
        markers?.includes('HouseholdAndroid/1') && markers.includes('HouseholdPhone/1')
}

// The marker only selects the Android UI. Enrollment also requires a fresh
// interactive login, an unlocked account, its session stamp and a key proof.
export function markPhoneLogin(request, session) {
    if (phoneClient(request, session.site)) session.phoneEnrollUntil = Date.now() + 5 * 60_000
}

function exact(input, fields) {
    return input && typeof input === 'object' && !Array.isArray(input) &&
        Object.keys(input).length === fields.length && fields.every(field => Object.hasOwn(input, field))
}

function proof(key, challenge, signature) {
    if (typeof signature !== 'string' || signature.length > 96) return false
    const bytes = Buffer.from(signature, 'base64url')
    return bytes.toString('base64url') === signature &&
        verify('sha256', Buffer.from(challenge), phonePublicKey(key), bytes)
}

const conflict = () => new HomeAssistantError('登录已变化，请刷新看板。', 409)
const invalid = () => new HomeAssistantError('手机登录请求无效。', 400)
const scopeFor = site => site.remote ? 'remote' : 'home'

export function createPhoneLogin({ store, accounts, appGrant, logins, homeSession, remoteSession,
    onEnroll = () => {}, now = Date.now }) {
    const pending = new Map()

    function canEnroll(session) {
        return Boolean(session && !session.phone && !session.computer && session.phoneEnrollUntil > now() &&
            (session.site.remote ? session.credentialId : session.appSession) && accounts.resolve(session)?.protected)
    }

    function describe(request, site, session) {
        if (!phoneClient(request, site)) return {}
        return { phoneLogin: true, ...(canEnroll(session) && { phoneEnroll: true }),
            ...(session?.phone && { trustedPhoneId: session.phone.id.slice(0, 8),
                trustedPhonePublicKey: session.phone.publicKey }) }
    }

    function enrollCheck(request, session, stamp) {
        requireSession(session)
        if (!canEnroll(session) || stamp !== session.sessionStamp ||
            request.headers['x-dashboard-session'] !== stamp) throw phoneDenied()
    }

    function options(request, site, session, input) {
        const enrolling = input?.action === 'enroll'
        if (!(enrolling ? exact(input, ['action', 'publicKey', 'device', 'sessionStamp']) :
            input?.action === 'resume' && exact(input, ['action', 'publicKey']))) throw invalid()
        const { publicKey, device, sessionStamp } = input
        if (enrolling) {
            enrollCheck(request, session, sessionStamp)
            if (typeof device !== 'string' || !device.trim() || device.length > 48 || /[\p{Cc}\p{Cf}]/u.test(device)) throw invalid()
        } else if (session) throw conflict()
        if (typeof publicKey !== 'string' || publicKey.length !== 122) throw invalid()
        const record = enrolling ? null : store.find(site.origin, scopeFor(site), publicKey)
        if (!enrolling && !record) throw phoneDenied()
        if (enrolling) phonePublicKey(publicKey)
        const time = now()
        for (const [key, item] of pending) if (item.until <= time) pending.delete(key)
        if (pending.size >= 128) throw new HomeAssistantError('请稍后再试。', 429)
        const challenge = 'household-phone-v1.' + nonce()
        pending.set(challenge, { origin: site.origin, scope: scopeFor(site), publicKey,
            device, sessionStamp, id: record?.id, generation: record?.generation, until: time + 60_000 })
        return { challenge }
    }

    function bind(session, { id, generation }, publicKey) {
        session.phone = { id, publicKey, active: () => store.active({ id, generation }) }
        delete session.phoneEnrollUntil
    }

    async function complete(request, response, site, session, input) {
        const challenge = input?.challenge
        const ticket = pending.get(challenge)
        pending.delete(challenge)
        if (!ticket || ticket.until <= now() || ticket.scope !== scopeFor(site) || ticket.origin !== site.origin) {
            throw new HomeAssistantError('手机验证已过期，请重试。', 410)
        }
        const { publicKey, device, sessionStamp, origin, scope } = ticket
        const fields = sessionStamp ? ['challenge', 'signature', 'sessionStamp'] : ['challenge', 'signature']
        if (!exact(input, fields)) throw invalid()
        if (!proof(publicKey, challenge, input.signature)) throw phoneDenied()
        if (sessionStamp) {
            enrollCheck(request, session, sessionStamp)
            if (sessionStamp !== input.sessionStamp) throw conflict()
            const grant = site.remote ? session.credentialId : appGrant.binding().revision
            if (!grant) throw phoneDenied()
            const binding = trustDigest(grant)
            const record = store.issue({ origin, scope, publicKey, device, binding,
                owner: session.owner, assistant: session.assistant }, () => requireSession(session))
            bind(session, record, publicKey)
            try {
                onEnroll(session)
            } catch (error) {
                store.revoke(record.id)
                delete session.phone
                throw error
            }
            return { ok: true, trustedPhoneId: record.id.slice(0, 8) }
        }

        if (session) throw conflict()
        const record = store.find(origin, scope, publicKey)
        if (!record || record.id !== ticket.id) throw phoneDenied()
        if (record.generation !== ticket.generation) throw conflict()
        // Revalidate the actual HA delegation. Do not issue a cookie or consume
        // another generation if the phone was revoked during this network call.
        const next = await (site.remote ? remoteSession : homeSession)(site, record)
        if (ticket.until <= now()) throw new HomeAssistantError('手机验证已过期，请重试。', 410)
        if (next.owner !== record.owner || accounts.resolve(next)?.owner !== record.assistant.owner) throw phoneDenied()
        if (!store.active(record)) {
            // A parallel successful resume supersedes this request. Keep the
            // native key in that case, only discard it for a revoked record.
            if (store.find(origin, scope, publicKey)?.id === record.id) throw conflict()
            throw phoneDenied()
        }
        requireSession(next)
        bind(next, store.rotate(record), publicKey)
        const id = logins.add(next)
        response.setHeader('Set-Cookie', cookie(site, sessionCookie, id, sessionLifetime))
        return { ok: true, trustedPhoneId: record.id.slice(0, 8) }
    }

    async function route(request, response, site, url, session) {
        if (request.method !== 'POST' || !phoneClient(request, site) || request.url !== url.pathname ||
            !['/api/phone/options', '/api/phone/verify'].includes(url.pathname)) {
            return send(response, 404, { error: '这个页面不存在。' })
        }
        const source = request.headers['sec-fetch-site']
        if (request.headers.origin !== site.origin || (source && source !== 'same-origin')) throw phoneDenied()
        const input = await body(request, 2048)
        const result = url.pathname === '/api/phone/options' ? options(request, site, session, input) :
            await complete(request, response, site, session, input)
        return send(response, 200, result)
    }

    function forget(session) {
        if (!session) return
        delete session.phoneEnrollUntil
        if (session.phone) store.revoke(session.phone.id)
    }
    return { describe, route, forget }
}
