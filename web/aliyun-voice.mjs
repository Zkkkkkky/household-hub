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

const missingFrame = '没有收到最新画面，请等画面就绪后再问一次。'

function sharedCameraTools(frame, text, askFrame) {
    let consumed = false
    const check = () => frame.controller.signal.throwIfAborted()
    const result = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], details: {} })
    return {
        shared: true, private: true, check,
        prompt: '用户问到眼前的情况时调用 inspect_camera。每句话只能读取一次最新共享画面。如无可用画面，请说明原因，不猜测。',
        tools: [{
            name: 'inspect_camera',
            description: '查看用户正在共享的最新一帧，返回可见事实。不能指定其他摄像头或改写问题。',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
            async execute(id, args, signal) {
                check()
                if (Object.keys(args).length) return result({ status: 'invalid_params' })
                if (consumed) return result({ status: 'limit', message: '本句已读取过共享画面。' })
                consumed = true
                const { jpeg, receivedAt } = frame
                frame.jpeg = null
                if (!jpeg || Date.now() - receivedAt > 1500) return result({ status: 'unavailable', message: missingFrame })
                const description = await askFrame(text, jpeg, signal)
                check()
                return result({ status: 'ok', description })
            },
        }],
    }
}

// The browser keeps one authenticated socket. Only ASR receives microphone
// audio. Each completed utterance has its own cancellable model and TTS work.
export function createVoiceCall({
    env = process.env, connect, stream, agentConfig, getPersona = () => defaultPersona,
} = {}) {
    const input = createSpeechInput({ env, connect })
    const agent = createVoiceAgent({ env, stream, config: agentConfig })
    const output = createSpeechOutput({ env, connect })
    const configured = input.configured && agent.configured && output.configured
    const preferred = env.HOUSEHOLD_OMNI_VOICE?.trim()
    const defaultVoice = knownVoice(preferred) ? preferred : 'Cherry'

    function start(client, { getDevices, readLanStatus, controls, toolPolicy, expiresAt, onClose, voice = defaultVoice, memory = null,
        cameraFrames, askFrame, createTurnTools, transferStatus, recordTiming = () => {} }) {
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
        const persistent = typeof memory?.appendExchange === 'function'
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
            const frame = vision
            vision = null
            clearTimeout(frame.timer)
            frame.jpeg = null
            frame.controller.abort()
        }

        async function shareVision(entityId) {
            stopVision()
            if (entityId === null) return send({ type: 'vision', state: 'off' })
            if (!cameraFrames || !askFrame || (toolPolicy && !toolPolicy.has('inspect_camera'))) {
                return send({ type: 'vision', state: 'error', message: '通话暂不支持共享画面。' })
            }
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
            return job === turn && !job.controller.signal.aborted && client.readyState === WebSocket.OPEN && validCall()
        }

        async function respond(job, text) {
            const { signal } = job.controller
            const id = 'reply-' + job.id
            let synthesis
            let turnTools
            let visual = false
            let privateLookup = false
            let phase = 'model'
            function check() {
                if (!live(job)) throw new Error('Expired turn')
                turnTools?.check()
                if (turnTools?.private) visual = visualContext = true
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
            function stopSharedTurn() {
                if (signal.aborted) return
                job.controller.abort()
                send({ type: 'done' })
            }

            const started = Date.now()
            function timeout() {
                if (!live(job)) return
                job.controller.abort()
                send({ type: 'notice', message: '本轮回复超时，请核对设备状态后再试。' })
            }
            let timer = setTimeout(timeout, 45_000)
            function onCamera() {
                if (phase === 'vision' || phase === 'sharing') return
                phase = job.share ? 'sharing' : 'vision'
                visual = visualContext = true
                clearTimeout(timer)
                timer = setTimeout(timeout, Math.max(0, started + 90_000 - Date.now()))
            }
            function releaseTools() {
                const current = turnTools
                turnTools = undefined
                current?.close?.()
            }
            signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
            async function askAgent() {
                if (job.share) {
                    visual = visualContext = true
                    if (job.share !== vision) return missingFrame
                    job.share.controller.signal.addEventListener('abort', stopSharedTurn, { once: true, signal })
                    turnTools = sharedCameraTools(job.share, text, askFrame)
                } else {
                    turnTools = createTurnTools?.(text, signal)
                }
                signal.addEventListener('abort', releaseTools, { once: true })
                try {
                    check()
                    const answer = await agent.answer({
                        text, history, style, memory, getDevices, readLanStatus, controls, toolPolicy, signal, check, send, onText,
                        turnTools, onCamera, transferStatus, onPrivateLookup: () => { privateLookup = true },
                    })
                    check()
                    turnTools?.finish?.(answer)
                    return answer
                } finally {
                    signal.removeEventListener('abort', releaseTools)
                    releaseTools()
                }
            }
            try {
                check()
                const forgotten = !job.share && memory?.forget?.(text)
                const answer = forgotten ? forgotten.answer : await askAgent()
                check()
                clearTimeout(timer)
                send({ type: 'transcript', role: 'assistant', id, text: answer, final: true })
                check()
                // Both captions are final. Playback can fail or be interrupted
                // independently, so commit this pair before starting synthesis.
                const eligible = !visual && !privateLookup && !forgotten && !isSensitiveMemory(text) && !isSensitiveMemory(answer)
                if (eligible && persistent) {
                    try {
                        memory.appendExchange(text, answer)
                    } catch {
                        send({ type: 'notice', message: '本轮通话文字未能保存，请检查本机存储。' })
                    }
                } else if (eligible) {
                    // Shared calls have only the current call's temporary context.
                    history.push({ role: 'user', content: text }, { role: 'assistant', content: answer })
                    if (history.length > 8) history.splice(0, 2)
                }
                phase = 'tts'
                prepareSpeech()
                synthesis.append(answer)
                await synthesis.finish()
                check()
                if (!persistent && eligible && !visualContext && memory?.capture) {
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
                    : phase === 'sharing' ? '暂时看不到摄像头画面，请检查共享状态。'
                    : phase === 'vision' ? '这次摄像头操作未能完成。如已调整云台，请先核对位置。'
                    : '文字管家未能完成回复，请检查模型配置。如已操作设备，请先核对状态。'
                send({ type: 'notice', message })
            } finally {
                job.share?.controller.signal.removeEventListener('abort', stopSharedTurn)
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
