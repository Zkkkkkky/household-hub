import { WebSocket } from 'ws'
import { maxImageBytes } from './aliyun-omni.mjs'
import { isSensitiveMemory } from './memory-extractor.mjs'
import { knownVoice } from './omni-voices.mjs'
import { defaultPersona, personaPrompt } from './persona.mjs'
import { recoveryPolicy } from './omni-recovery.mjs'
import { createSpeechInput } from './voice-asr.mjs'
import { createVoiceAgent } from './voice-agent.mjs'
import { createSpeechOutput } from './voice-tts.mjs'

const backlogLimit = 512 * 1024
const callLimit = 30 * 60_000
const visionLimit = 5 * 60_000
const silence = Buffer.alloc(2560)

function clientCommand(data) {
    try {
        const request = JSON.parse(data.toString())
        if (request?.type === 'mute' && Object.keys(request).length === 1) return request
        if (request?.type !== 'vision' || Object.keys(request).length !== 2) return
        const { entityId } = request
        if (entityId === null || (typeof entityId === 'string' && /^camera\.[a-z0-9_]{1,248}$/.test(entityId))) return request
    } catch {}
}

// The browser keeps one authenticated socket. Only ASR receives microphone
// audio. Each completed utterance has its own cancellable model and TTS work.
export function createVoiceCall({
    env = process.env, connect, stream, getPersona = () => defaultPersona,
} = {}) {
    const input = createSpeechInput({ env, connect })
    const agent = createVoiceAgent({ env, stream })
    const output = createSpeechOutput({ env, connect })
    const configured = input.configured && agent.configured && output.configured
    const preferred = env.HOUSEHOLD_OMNI_VOICE?.trim()
    const defaultVoice = knownVoice(preferred) ? preferred : 'Cherry'

    function start(client, { getDevices, controls, toolPolicy, expiresAt, onClose, voice = defaultVoice, memory = null,
        cameraFrames, askFrame, cameraQuestion, inspectCamera, recordTiming = () => {} }) {
        const startedAt = performance.now()
        function timing(name, outcome) {
            try { recordTiming(name, performance.now() - startedAt, outcome) }
            catch { /* Metrics must not interfere with a call. */ }
        }
        let style
        let recognition
        let ready = false
        let closed = false
        let muted = false
        let turn
        let vision = null
        let visualContext = false
        const history = []
        let lastFrame = Date.now()
        let credit = 80
        const startup = setTimeout(() => close('语音识别连接超时，请重新通话。', 1000, 'timeout'), 15000)
        const lifetime = setTimeout(() => close('本次通话已满 30 分钟。'), callLimit)
        const expiry = setTimeout(() => close('登录已过期，请重新连接。', 4001), Math.max(0, expiresAt - Date.now()))
        const heartbeat = setInterval(() => {
            if (Date.now() - lastFrame > 45_000) return close('通话连接已中断。')
            if (client.readyState === WebSocket.OPEN) client.ping()
        }, 15000)
        client.on('pong', () => { lastFrame = Date.now() })

        function close(message, code = 1000, outcome = 'error') {
            if (closed) return
            closed = true
            clearTimeout(startup)
            clearTimeout(lifetime)
            clearTimeout(expiry)
            clearInterval(heartbeat)
            turn?.controller.abort()
            stopVision()
            recognition?.close()
            history.length = 0
            if (!ready) timing('omni_provider', outcome)
            timing('omni_duration', ready ? 'ok' : outcome)
            if (client.readyState === WebSocket.OPEN) {
                if (message && code !== 4001) client.send(JSON.stringify({ type: 'error', message }))
                client.close(code)
            }
            try { memory?.finish?.() } catch { /* A storage failure must not block hangup. */ }
            onClose()
        }

        function validCall() {
            if (closed) return false
            if (Date.now() >= expiresAt) {
                close('登录已过期，请重新连接。', 4001)
                return false
            }
            try {
                if (memory?.valid?.() !== false) return true
            } catch { /* Do not relay a call whose authorization cannot be verified. */ }
            close('通话引用的记忆已失效，请重新通话。')
            return false
        }

        function send(event) {
            if (!validCall() || client.readyState !== WebSocket.OPEN) return
            if (client.bufferedAmount > backlogLimit) return close('通话网络拥堵，请重新连接。')
            client.send(Buffer.isBuffer(event) ? event : JSON.stringify(event))
        }

        function stopVision() {
            if (!vision) return
            clearTimeout(vision.timer)
            vision.controller.abort()
            vision = null
        }

        async function shareVision(entityId) {
            stopVision()
            if (entityId === null) return send({ type: 'vision', state: 'off' })
            if (!cameraFrames || !askFrame) return send({ type: 'vision', state: 'error', message: '通话暂不支持共享画面。' })
            const controller = new AbortController()
            const { signal } = controller
            const timer = setTimeout(() => {
                stopVision()
                send({ type: 'vision', state: 'off', message: '共享已满 5 分钟，已自动停止。' })
            }, visionLimit)
            vision = { controller, timer }
            if (turn && !turn.final) turn.share ??= vision
            send({ type: 'vision', state: 'starting' })
            if (signal.aborted) return
            try {
                for await (const jpeg of cameraFrames(entityId, signal)) {
                    if (signal.aborted || !validCall()) return
                    if (!Buffer.isBuffer(jpeg) || !jpeg.length || jpeg.length > maxImageBytes) break
                    const first = vision.receivedAt === undefined
                    vision.jpeg = jpeg
                    vision.receivedAt = Date.now()
                    if (first) send({ type: 'vision', state: 'active' })
                }
            } catch { /* Do not expose transport errors or camera addresses. */ }
            if (signal.aborted) return
            stopVision()
            send({ type: 'vision', state: 'error', message: '画面不可用，已停止共享。请检查摄像头和查看权限。' })
        }

        function live(job) {
            return job === turn && !job.controller.signal.aborted && validCall()
        }

        async function respond(job, text) {
            const { signal } = job.controller
            const id = 'reply-' + job.id
            let synthesis
            let visual = false
            let phase = 'model'
            function check() {
                if (!live(job)) throw new Error('Expired turn')
            }
            function prepareSpeech() {
                check()
                synthesis ??= output.start({ voice, signal, onAudio(pcm) { if (live(job)) send(pcm) } })
            }
            function onText(partial) {
                // Overlap the TTS handshake with generation. A tool call can still
                // follow the first tokens, so speak only the completed answer.
                prepareSpeech()
                send({ type: 'transcript', role: 'assistant', id, text: partial, final: false })
            }
            async function look(question) {
                check()
                visual = visualContext = true
                phase = 'vision'
                send({ type: 'lookup', tool: 'inspect_camera' })
                if (job.share) {
                    const frame = job.share
                    if (frame !== vision || !frame.jpeg || Date.now() - frame.receivedAt > 1500) {
                        return '没有收到最新画面，请等画面就绪后再问一次。'
                    }
                    const jpeg = frame.jpeg
                    frame.jpeg = null
                    return askFrame(text, jpeg, AbortSignal.any([signal, frame.controller.signal]))
                }
                return (await inspectCamera(question, signal)).answer
            }

            const timer = setTimeout(() => {
                if (!live(job)) return
                job.controller.abort()
                send({ type: 'notice', message: '本轮回复超时，请核对设备状态后再试。' })
            }, 45_000)
            signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
            try {
                check()
                const question = !job.share && inspectCamera && (!toolPolicy || toolPolicy.has('inspect_camera')) &&
                    cameraQuestion?.(text)
                const answer = job.share || question?.intent === 'direct' ? await look(question) :
                    await agent.answer({
                        text, history, style, memory, getDevices, controls, toolPolicy, signal, check, send, onText,
                        inspectCamera: question ? () => look(question) : undefined,
                    })
                check()
                clearTimeout(timer)
                send({ type: 'transcript', role: 'assistant', id, text: answer, final: true })
                check()
                // Keep completed text available for "repeat that" even if the
                // speaker is interrupted or synthesis fails. Never retain images.
                if (!visual) {
                    history.push({ role: 'user', content: text }, { role: 'assistant', content: answer })
                    if (history.length > 8) history.splice(0, 2)
                }
                phase = 'tts'
                prepareSpeech()
                synthesis.append(answer)
                await synthesis.finish()
                check()
                if (!visualContext && memory?.capture && !isSensitiveMemory(text) && !isSensitiveMemory(answer)) {
                    try {
                        memory.capture({ role: 'user', id: job.id, text })
                        memory.capture({ role: 'assistant', id, text: answer })
                    } catch { /* Local storage failures must not interrupt playback. */ }
                }
                send({ type: 'done' })
            } catch {
                if (!live(job)) return
                job.controller.abort()
                const message = phase === 'tts' ? '语音合成失败，请查看字幕并检查百炼音色和模型权限。'
                    : phase === 'vision' ? '暂时看不到摄像头画面，请检查共享状态。'
                    : '文字管家未能完成回复，请检查模型配置。如已操作设备，请先核对状态。'
                send({ type: 'notice', message })
            } finally {
                clearTimeout(timer)
            }
        }

        client.on('close', () => close())
        client.on('error', () => close())
        let previous = Date.now()
        client.on('message', (data, binary) => {
            if (!validCall()) return
            const now = Date.now()
            credit = Math.min(80, credit + (now - previous) / 80)
            previous = lastFrame = now
            if (!ready || credit < 1) return close('无效的通话数据。', 1008)
            credit--
            if (!binary) {
                const request = clientCommand(data)
                if (!request) return close('无效的通话请求。', 1008)
                if (request.type === 'mute') {
                    if (muted) return
                    muted = true
                    if (turn && !turn.final) turn.controller.abort()
                    // End the ASR segment even though the browser stops sending PCM.
                    for (let i = 0; i < 8; i++) recognition.append(silence)
                    return
                }
                void shareVision(request.entityId)
                return
            }
            if (data.length !== 2560) return close('无效的通话音频。', 1008)
            muted = false
            recognition.append(data)
        })

        if (!configured) {
            close('请配置文字管家和百炼语音服务。')
            return close
        }
        try {
            style = personaPrompt(getPersona(), 'voice')
            recognition = input.start({
                onReady() {
                    if (!validCall()) return
                    clearTimeout(startup)
                    timing('omni_provider', 'ok')
                    ready = true
                    send({ type: 'ready' })
                },
                onStart(id) {
                    if (muted || !validCall()) return
                    turn?.controller.abort()
                    turn = { id, controller: new AbortController(), share: vision }
                    send({ type: 'speech' })
                },
                onStop(id) {
                    if (turn?.id === id && live(turn)) send({ type: 'waiting' })
                },
                onText(id, text, final) {
                    if (turn?.id !== id || !live(turn) || turn.final) return
                    send({ type: 'transcript', role: 'user', id, text, final })
                    if (!final) return
                    turn.final = true
                    void respond(turn, text)
                },
                onFailure(id) {
                    if (turn?.id !== id || !live(turn)) return
                    turn.controller.abort()
                    send({ type: 'notice', message: '这句没听清，请再说一次。' })
                },
                onError: close,
            })
        } catch {
            close('无法启动语音通话，请检查配置。')
        }
        return close
    }

    return {
        configured, defaultVoice, start, model: agent.model, recognition: input.model, synthesis: output.model,
        ...recoveryPolicy(env),
    }
}
