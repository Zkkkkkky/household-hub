import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { openOmniSocket, realtimeConnection } from './aliyun-omni.mjs'

export const ttsModel = 'qwen3-tts-flash-realtime'

export function createSpeechOutput({ env = process.env, connect = (url, options) => new WebSocket(url, options) } = {}) {
    const connection = realtimeConnection(env, ttsModel)

    // Each reply owns its socket. Interrupting a reply also discards its buffered text and late audio.
    function start({ voice = 'Cherry', signal, onAudio }) {
        const { promise: done, resolve, reject } = Promise.withResolvers()
        // The connection can fail while the caller is still generating text.
        done.catch(() => {})
        let socket
        let phase = 'connecting'
        let pending = ''
        let textLength = 0
        let sentText = false
        let ending = false
        let receivedAudio = false
        let timeout

        function close(error) {
            if (phase === 'closed') return
            phase = 'closed'
            pending = ''
            clearTimeout(timeout)
            signal.removeEventListener('abort', abort)
            if (socket && socket.readyState < WebSocket.CLOSING) socket.close()
            if (error !== undefined) reject(error)
            else resolve()
        }
        function abort() {
            close(signal.reason ?? new DOMException('通话已中断。', 'AbortError'))
        }
        function fail() {
            close(new Error('语音合成失败，请检查网络、音色和百炼模型权限。'))
        }
        function deadline(ms = 30_000) {
            clearTimeout(timeout)
            timeout = setTimeout(() => close(new Error('语音合成超时，请稍后再试。')), ms)
        }
        function send(event) {
            socket.send(JSON.stringify({ event_id: randomUUID(), ...event }))
        }
        function flush() {
            if (phase !== 'ready') return
            try {
                if (pending.trim()) {
                    send({ type: 'input_text_buffer.append', text: pending })
                    sentText = true
                    pending = ''
                    deadline()
                }
                if (ending) {
                    if (!sentText) return fail()
                    phase = 'draining'
                    send({ type: 'session.finish' })
                    deadline()
                }
            } catch { fail() }
        }
        function append(text) {
            if (ending || phase === 'closed') return
            if (typeof text !== 'string' || textLength + text.length > 16_000) return fail()
            pending += text
            textLength += text.length
            flush()
        }
        function finish() {
            ending = true
            flush()
            return done
        }
        function receive(event) {
            if (phase === 'closed') return
            if (event.type === 'error') return fail()
            if (phase === 'connecting' && event.type === 'session.created') {
                phase = 'configuring'
                send({ type: 'session.update', session: {
                    mode: 'server_commit', voice, language_type: 'Chinese', response_format: 'pcm', sample_rate: 24000,
                } })
            } else if (phase === 'configuring' && event.type === 'session.updated') {
                const { sample_rate = 24000, response_format = 'pcm' } = event.session ?? {}
                if (sample_rate !== 24000 || response_format !== 'pcm') return fail()
                phase = 'ready'
                // A preconnected socket can wait for a tool round trip. The
                // caller allows 45 s for the full text generation step.
                deadline(50_000)
                flush()
            } else if (event.type === 'response.audio.delta') {
                if (!sentText || typeof event.delta !== 'string') return fail()
                const pcm = Buffer.from(event.delta, 'base64')
                if (!pcm.length || pcm.length % 2 || pcm.toString('base64') !== event.delta) return fail()
                receivedAudio = true
                deadline()
                onAudio(pcm)
            } else if (event.type === 'response.done' && event.response?.status !== 'completed') {
                fail()
            } else if (event.type === 'session.finished') {
                // server_commit can return multiple responses, including one after session.finish.
                if (phase !== 'draining' || !receivedAudio) return fail()
                close()
            }
        }

        if (signal.aborted) abort()
        else if (!connection.configured) fail()
        else {
            signal.addEventListener('abort', abort, { once: true })
            deadline(15_000)
            try {
                socket = openOmniSocket(connect, connection)
                socket.on('error', fail)
                socket.on('close', fail)
                socket.on('message', data => {
                    try { receive(JSON.parse(data.toString())) } catch { fail() }
                })
            } catch { fail() }
        }
        return { append, finish, done }
    }
    return { configured: connection.configured, model: ttsModel, start }
}
