import { WebSocket } from 'ws'
import { openOmniSocket, realtimeConnection } from './aliyun-omni.mjs'
import { validateVoicePcm, voiceError } from './voice.mjs'

export const asrModel = 'qwen3-asr-flash-realtime'
const settings = {
    input_audio_format: 'pcm',
    sample_rate: 16000,
    input_audio_transcription: { language: 'zh' },
    turn_detection: { type: 'server_vad', threshold: 0.2, silence_duration_ms: 400 },
}

function validOptionalId(id) {
    return id === undefined || (typeof id === 'string' && id.length <= 128 && id.trim() !== '')
}

// One recording per connection. No microphone stream, VAD or partial transcription
// can trigger a message before the user releases the button.
export function createPushToTalkInput({ env = process.env, connect = (url, options) => new WebSocket(url, options) } = {}) {
    const connection = realtimeConnection(env, asrModel)

    async function transcribe(pcm, signal) {
        if (!connection.configured) throw voiceError(503, '请配置百炼语音识别的密钥和业务空间。')
        validateVoicePcm(pcm)
        return new Promise((resolve, reject) => {
            let socket
            let phase = 'connecting'
            let sequence = 0
            let committed = false
            let itemId
            let text
            const timeout = setTimeout(() => finish(voiceError(504, '语音识别超时，请重试。')), 20_000)

            function finish(error) {
                if (phase === 'closed') return
                phase = 'closed'
                clearTimeout(timeout)
                signal?.removeEventListener('abort', abort)
                if (socket && socket.readyState < WebSocket.CLOSING) socket.close()
                if (error) reject(error)
                else resolve(text)
            }
            function abort() {
                finish(Object.assign(voiceError(499, '语音识别已取消。'), { name: 'AbortError' }))
            }
            function fail(code) {
                // Never forward provider responses, upstream login errors or the recording.
                if ([401, 403, 404, 'InvalidApiKey', 'invalid_api_key', 'AccessDenied', 'access_denied', 'ModelNotFound'].includes(code)) {
                    return finish(voiceError(503, '请检查百炼语音识别的密钥、地域和模型权限。'))
                }
                if ([429, 'Throttling.RateQuota', 'Throttling.BurstRate', 'LimitRequests', 'limit_requests'].includes(code)) {
                    return finish(voiceError(429, '语音识别请求过多，请稍后重试。'))
                }
                if (code === 'Throttling.AllocationQuota' || code === 'insufficient_quota') {
                    return finish(voiceError(503, '请检查百炼语音识别的可用额度。'))
                }
                finish(voiceError(502, '语音识别服务暂不可用，请稍后重试。'))
            }
            function send(event) {
                socket.send(JSON.stringify({ event_id: 'event_' + ++sequence, ...event }))
            }
            function receive(event) {
                const { type, item_id: id } = event
                if (type === 'error') return fail(event.error?.code)
                if (type === 'session.created' && phase === 'connecting') {
                    phase = 'configuring'
                    return send({ type: 'session.update', session: { ...settings, turn_detection: null } })
                }
                if (type === 'session.updated' && phase === 'configuring') {
                    if (event.session?.turn_detection != null) return fail()
                    phase = 'transcribing'
                    // At most 30 s of PCM, 1.28 MB after Base64 encoding, below the 15 MiB manual limit.
                    send({ type: 'input_audio_buffer.append', audio: pcm.toString('base64') })
                    send({ type: 'input_audio_buffer.commit' })
                    return send({ type: 'session.finish' })
                }
                if (type === 'session.finished') return text ? finish() : fail()
                if (phase !== 'transcribing') return
                if (type === 'input_audio_buffer.committed') {
                    // In manual mode the acknowledgement can omit item_id. This
                    // socket carries exactly one recording and one commit.
                    if (committed || !validOptionalId(id)) return fail()
                    committed = true
                    itemId = id
                } else if (type === 'conversation.item.input_audio_transcription.failed') {
                    finish(voiceError(422, '没有听清，请再说一次。'))
                } else if (type === 'conversation.item.input_audio_transcription.completed') {
                    if (!committed || text || !validOptionalId(id) || (itemId !== undefined && id !== itemId)) return fail()
                    text = typeof event.transcript === 'string' && event.transcript.trim()
                    if (!text || text.length > 500 || !/[\p{L}\p{N}]/u.test(text)) {
                        finish(voiceError(422, '没有听清，请再说一次。'))
                    }
                }
            }

            if (signal?.aborted) return abort()
            signal?.addEventListener('abort', abort, { once: true })
            try {
                socket = openOmniSocket(connect, connection)
                socket.on('unexpected-response', (_, response) => fail(response.statusCode))
                socket.on('error', () => fail())
                socket.on('close', () => fail())
                socket.on('message', data => {
                    if (phase === 'closed') return
                    try { receive(JSON.parse(data.toString())) } catch { fail() }
                })
            } catch { fail() }
        })
    }
    return { configured: connection.configured, model: asrModel, transcribe }
}

export function createSpeechInput({ env = process.env, connect = (url, options) => new WebSocket(url, options) } = {}) {
    const connection = realtimeConnection(env, asrModel)

    function start({ onReady, onStart, onStop, onText, onFailure, onError }) {
        let socket
        let heartbeat
        let lastSeen = Date.now()
        let sequence = 0
        let ready = false
        let closed = false
        let turn
        const seen = new Set()

        function close() {
            if (closed) return
            closed = true
            clearInterval(heartbeat)
            clearTimeout(turn?.timer)
            turn = null
            // Hangup cancels the unfinished sentence. session.finish would flush it.
            if (socket && socket.readyState < WebSocket.CLOSING) socket.close()
        }

        function fail(message) {
            if (closed) return
            close()
            onError(message)
        }

        function send(event) {
            if (socket.readyState !== WebSocket.OPEN) return fail('语音识别连接已中断，请重新通话。')
            if (socket.bufferedAmount > 64 * 1024) return fail('语音识别网络拥堵，请重新通话。')
            try { socket.send(JSON.stringify({ event_id: 'event_' + ++sequence, ...event })) }
            catch { fail('无法发送语音，请重新通话。') }
        }

        function append(pcm) {
            if (closed || !ready) return
            if (!Buffer.isBuffer(pcm) || pcm.length !== 2560) return fail('通话音频格式有误，请重新通话。')
            send({ type: 'input_audio_buffer.append', audio: pcm.toString('base64') })
        }

        function discard() {
            const { id, timer } = turn
            turn = null
            clearTimeout(timer)
            onFailure(id)
        }

        // Bind both the VAD boundary and the final transcript to this turn.
        // A partial, late or duplicated result must never start a device action.
        function complete() {
            if (!turn) return
            if (!turn.stopped || !turn.transcript) {
                turn.timer ??= setTimeout(discard, 5000)
                return
            }
            const { id, transcript, timer } = turn
            turn = null
            clearTimeout(timer)
            onText(id, transcript, true)
        }

        function receive(event) {
            const { type, item_id: id } = event
            if (type === 'error') return fail('语音识别服务异常，请检查百炼模型权限和额度。')
            if (type === 'session.finished') return fail('语音识别会话已结束，请重新通话。')
            if (type === 'session.created' && !sequence) return send({ type: 'session.update', session: settings })
            if (type === 'session.updated' && sequence && !ready) {
                ready = true
                return onReady()
            }
            if (!ready || typeof id !== 'string' || !id.trim() || id.length > 128) return
            if (type === 'input_audio_buffer.speech_started') {
                if (seen.has(id)) return
                seen.add(id)
                clearTimeout(turn?.timer)
                turn = { id }
                return onStart(id)
            }
            if (id !== turn?.id) return
            switch (type) {
                case 'input_audio_buffer.speech_stopped':
                    if (turn.stopped) return
                    turn.stopped = true
                    onStop(id)
                    return complete()
                case 'conversation.item.input_audio_transcription.text': {
                    const { text = '', stash = '' } = event
                    if (turn.transcript || typeof text !== 'string' || typeof stash !== 'string') return
                    const draft = text + stash
                    if (draft && draft.length <= 500) onText(id, draft, false)
                    return
                }
                case 'conversation.item.input_audio_transcription.failed':
                    return discard()
                case 'conversation.item.input_audio_transcription.completed': {
                    if (turn.transcript) return
                    const text = typeof event.transcript === 'string' && event.transcript.trim()
                    if (!text || text.length > 500 || !/[\p{L}\p{N}]/u.test(text)) return discard()
                    turn.transcript = text
                    return complete()
                }
            }
        }

        if (!connection.configured) {
            fail('请配置百炼语音识别的密钥和业务空间。')
            return { append, close }
        }
        try {
            socket = openOmniSocket(connect, connection)
            socket.on('error', () => fail('无法连接语音识别服务，请检查网络和百炼配置。'))
            socket.on('close', () => fail('语音识别连接已中断，请重新通话。'))
            socket.on('pong', () => { lastSeen = Date.now() })
            socket.on('message', data => {
                if (closed) return
                lastSeen = Date.now()
                try { receive(JSON.parse(data.toString())) }
                catch { fail('无法读取语音识别结果，请重新通话。') }
            })
            heartbeat = setInterval(() => {
                if (Date.now() - lastSeen >= 45_000) return fail('语音识别连接超时，请重新通话。')
                if (socket.readyState === WebSocket.OPEN) socket.ping()
            }, 15_000)
        } catch {
            fail('无法建立语音识别连接，请检查百炼配置。')
        }
        return { append, close }
    }

    return { configured: connection.configured, model: asrModel, start }
}
