import { once } from 'node:events'
import { nonce } from './auth/cookies.mjs'
import { isCurrent, requireSession } from './auth/sessions.mjs'
import { send } from './network/http.mjs'
import { knownVoice } from './omni-voices.mjs'
import { readVoicePcm, voiceError } from './voice.mjs'

// Only the visible answer is eligible. Skip code blocks, link destinations
// and markup, without modifying the message shown or stored in chat.
function spokenAnswer(answer) {
    if (typeof answer !== 'string') return ''
    const text = answer.slice(0, 16_000)
        .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, ' ')
        .replace(/!?\[([^\[\]\n]*)\]\([^\n)]*\)/g, '$1')
        .replace(/https?:\/\/[^\s，。！？、]+/gi, ' ')
        .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+/gm, '')
        .replace(/^[-| :\t]{3,}$/gm, '')
        .replace(/(\d)\s*\*(?=\s*\d)/g, '$1乘')
        .replace(/[*_`~]/g, '').replace(/\|/g, '，')
        .replace(/\s+/g, ' ').trim()
    return /[\p{L}\p{N}]/u.test(text) ? text : ''
}

// Keep long answers interruptible. Prefer a sentence boundary and never
// split a surrogate pair between synthesis requests.
function* passages(text) {
    const chars = Array.from(text)
    for (let start = 0; start < chars.length;) {
        let end = Math.min(start + 500, chars.length)
        if (end < chars.length) {
            for (let i = end - 1; i >= start + 250; i--) {
                if (/[。！？；!?]/u.test(chars[i])) {
                    end = i + 1
                    break
                }
            }
        }
        const part = chars.slice(start, end).join('').trim()
        if (part) yield part
        start = end
    }
}

export function createChatVoice({ input, output, defaultVoice }) {
    const tickets = new WeakMap()
    const recordings = new WeakMap()
    const playbacks = new WeakMap()

    function discard(session) {
        clearTimeout(tickets.get(session)?.timer)
        tickets.delete(session)
    }

    function clear(session) {
        discard(session)
        for (const jobs of [recordings, playbacks]) {
            jobs.get(session)?.abort(voiceError(403, '语音授权已变化，请刷新页面。'))
        }
    }

    function prepareReply(session, result) {
        discard(session)
        const reply = { ...result }
        delete reply.speechId
        if (!output.configured || !isCurrent(session)) return reply
        const text = spokenAnswer(reply.answer)
        if (!text) return reply
        const speechId = nonce()
        const expiresAt = Math.min(Date.now() + 60_000, session.mustEndAt)
        const timer = setTimeout(() => tickets.delete(session), expiresAt - Date.now())
        timer.unref()
        tickets.set(session, { speechId, text, expiresAt, timer, stamp: session.sessionStamp })
        return { ...reply, speechId }
    }

    // Each session has one slot per direction. Stop upstream work as soon as
    // the page disconnects, permissions change, or the login expires.
    async function run(jobs, session, response, operation) {
        requireSession(session)
        if (response.destroyed || response.writableEnded) return
        if (jobs.has(session)) throw voiceError(429, '正在处理另一条语音，请稍后再试。')
        const controller = new AbortController()
        const { signal } = controller
        jobs.set(session, controller)
        const close = () => controller.abort()
        response.once('close', close)
        const expiry = setTimeout(() => controller.abort(voiceError(401, '登录已过期，请重新连接。')),
            session.mustEndAt - Date.now())
        function check() {
            signal.throwIfAborted()
            requireSession(session)
        }
        try {
            await operation(signal, check)
        } catch (error) {
            if (response.destroyed || response.writableEnded) return
            // JSON would be interpreted as PCM once streaming has begun.
            if (response.headersSent) return response.destroy()
            if (signal.aborted && !signal.reason?.status) return
            throw signal.aborted ? signal.reason : error
        } finally {
            clearTimeout(expiry)
            response.off('close', close)
            jobs.delete(session)
            controller.abort()
        }
    }

    function recognize(session, request, response) {
        return run(recordings, session, response, async (signal, check) => {
            if (!input.configured) throw voiceError(503, '请先配置百炼语音识别服务。')
            const interrupt = () => request.destroy()
            signal.addEventListener('abort', interrupt, { once: true })
            const pcm = await readVoicePcm(request).finally(() => signal.removeEventListener('abort', interrupt))
            check()
            let text
            try {
                text = await input.transcribe(pcm, signal)
            } catch (error) {
                if (error.status === 422) throw voiceError(422, '没有听清，请再说一次。')
                if (error.status === 429) throw voiceError(429, '语音识别请求过多，请稍后重试。')
                if (error.status === 504) throw voiceError(504, '语音识别超时，请重试。')
                if (error.status === 503) throw voiceError(503, '请检查百炼语音识别的配置、权限和额度。')
                throw voiceError(502, '语音识别服务暂不可用，请稍后重试。')
            }
            check()
            send(response, 200, { text })
        })
    }

    function synthesize(session, payload, response) {
        return run(playbacks, session, response, async (signal, check) => {
            if (!output.configured) throw voiceError(503, '请先配置百炼语音合成服务。')
            if (typeof payload?.speechId !== 'string' ||
                Object.keys(payload).some(key => !['speechId', 'voice', 'sessionStamp'].includes(key))) {
                throw voiceError(400, '无效的语音播放请求。')
            }
            const voice = payload.voice ?? (knownVoice(defaultVoice) ? defaultVoice : 'Cherry')
            if (!knownVoice(voice)) throw voiceError(400, '未找到所选音色。')
            const ticket = tickets.get(session)
            if (!ticket || payload.speechId !== ticket.speechId || ticket.expiresAt <= Date.now() ||
                ticket.stamp !== session.sessionStamp || payload.sessionStamp !== session.sessionStamp) {
                throw voiceError(410, '本条回复的语音已过期，请查看文字。')
            }
            // Consume before contacting the provider, including on provider failure.
            discard(session)
            try {
                function onAudio(pcm) {
                    if (signal.aborted) return
                    check()
                    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 ||
                        response.writableLength + pcm.length > 4 * 1024 * 1024) throw new Error('Invalid or stalled PCM stream')
                    if (!response.headersSent) response.writeHead(200, {
                        'Content-Type': 'audio/pcm;rate=24000;channels=1',
                        'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
                    })
                    response.write(pcm)
                }
                for (const part of passages(ticket.text)) {
                    check()
                    const speech = output.start({ voice, signal, onAudio })
                    speech.append(part)
                    await speech.finish()
                    if (response.writableNeedDrain) await once(response, 'drain', { signal })
                }
                if (!response.headersSent) throw new Error('Empty PCM stream')
            } catch {
                throw voiceError(502, '语音合成失败，请查看文字并检查百炼音色和模型权限。')
            }
            check()
            response.end()
        })
    }

    return { prepareReply, recognize, synthesize, clear }
}
