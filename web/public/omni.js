import { createOmniAudio, prepareOmniAudio } from './omni-audio.js'

export function createOmni({ byId, beforeStart, onTranscript, onControlResult, onChange, onExpired, onEnableMemory, picker, jsonRequest, createAudio = createOmniAudio, recordTiming = () => {}, legacy = false }) {
    const bar = byId('omni-bar')
    const toggle = byId('omni-toggle')
    const label = byId('omni-label')
    const status = byId('omni-status')
    const mute = byId('omni-mute')
    const memory = byId('omni-memory')
    const personal = byId('omni-personal')
    let enabled = false
    let configured = false
    let callModel
    let memoryStamp = null
    let canEnableMemory = false
    let remoteStamp = null
    let login = null
    let redial = false
    let prepared = null
    let call = null
    let message = ''

    function prepare() {
        // Preload local code only. Never ask for a device or start a provider
        // connection outside an explicit dial gesture.
        if (!enabled || !configured || call || globalThis.document?.hidden) return
        prepared?.release()
        prepared = prepareOmniAudio()
    }

    function milestone(job, next, outcome = 'ok') {
        const now = performance.now()
        try {
            if (job.phase) recordTiming(job.phase, now - job.since, outcome)
            if (next === 'done') {
                const total = now - job.started
                recordTiming(job.redial ? 'omni_redial' : 'omni_ready', total, total >= 20_000 ? 'timeout' : outcome)
            }
        } catch { /* Local diagnostics must never block microphone shutdown. */ }
        job.phase = next
        job.since = now
        if (next === 'done') job.phase = null
    }

    function display() {
        bar.hidden = !enabled
        bar.dataset.active = String(Boolean(call))
        toggle.disabled = !enabled
        toggle.setAttribute('aria-pressed', String(Boolean(call)))
        label.textContent = call ? '挂断' : onEnableMemory ? '共享通话' : redial ? '重新拨打' : '实时通话'
        mute.hidden = !call
        memory.hidden = Boolean(call) || (!memoryStamp && !canEnableMemory)
        personal.disabled = memory.hidden
        if (onEnableMemory) personal.textContent = memoryStamp ? '个人通话 · 与文字共用记录' : '开启并拨打个人通话'
        else if (memory.hidden) personal.checked = false
        mute.setAttribute('aria-pressed', String(Boolean(call?.muted)))
        mute.textContent = call?.muted ? '取消静音' : '静音'
        const context = onEnableMemory ? '对应的对话上下文' : personal.checked ? '相关记忆、近期原文和摘要' : '相关共享记忆'
        const disclosure = '通话可直接控制设备。阿里云百炼接收语音和回复文本，用于识别和朗读。转写和' +
            context + '会发给' + (callModel ? '文字模型 ' + callModel : '文字模型') + '。'
        const statusText = call?.muted ? ['麦克风已静音', call.notice].filter(Boolean).join(' · ')
            : call?.notice || picker?.notice || message || disclosure
        const text = !onEnableMemory && call?.personal && call.ready ? '个人记忆已启用 · ' + statusText : statusText
        if (status.textContent !== text) status.textContent = text
    }

    function render(options) {
        enabled = Boolean(options.enabled)
        configured = Boolean(options.configured)
        callModel = options.callModel
        remoteStamp = options.remote ? options.sessionStamp : null
        if (options.sessionStamp !== login) {
            prepared?.release()
            login = options.sessionStamp
            redial = false
            message = ''
        }
        const stamp = enabled && configured && options.voiceMemory && options.sessionStamp || null
        canEnableMemory = Boolean(onEnableMemory && enabled && configured && options.memberAvailable && !options.remote)
        if (stamp !== memoryStamp) personal.checked = false
        memoryStamp = stamp
        if (call && (call.login !== login || call.remoteStamp !== remoteStamp)) return stop('登录已切换，请重新通话。')
        if (call && (!enabled || !configured)) return stop()
        if (call?.personal && call.personal !== memoryStamp && !call.enabling) return stop('个人记忆授权已变化，通话已断开。')
        if (!enabled) {
            prepared?.release()
            picker?.stop()
            redial = false
            message = ''
        }
        display()
    }

    function stop(reason = '', retry = false) {
        prepared?.release()
        picker?.stop()
        redial = Boolean(retry && login && call?.ready)
        personal.checked = false
        if (!call) {
            message = ''
            return display()
        }
        const { audio, socket, timer, access } = call
        if (!call.ready) milestone(call, 'done', reason.includes('超时') ? 'timeout' : 'error')
        clearTimeout(call.visionTimer)
        call = null
        clearTimeout(timer)
        access?.abort()
        audio.stop()
        if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000)
        message = reason
        display()
        onChange()
    }

    function interrupt() {
        // Quick redial starts a new call, never restores a microphone, camera
        // or per-call personal consent. A duplicate pagehide keeps the hint.
        if (!call) {
            prepared?.release()
            picker?.stop()
            personal.checked = false
            return display()
        }
        stop('上次通话已结束，可重新拨打。个人记忆和画面共享需重新选择。', true)
    }

    function sendCommand(job, command) {
        try {
            if (job.socket.readyState !== WebSocket.OPEN || job.socket.bufferedAmount > 32000) {
                return stop('网络异常，通话已断开。')
            }
            job.socket.send(JSON.stringify(command))
            return true
        } catch {
            stop('通话状态同步失败，已断开通话。')
        }
    }

    // Only request a known HA camera by ID. The browser never relays image data.
    function shareCamera(entityId) {
        if (!call?.ready || call.vision?.state === 'stopping') return
        if (entityId === null ? !call.vision?.entityId
            : call.muted || call.vision?.entityId || !/^camera\.[a-z0-9_]+$/.test(entityId)) return
        const job = call
        if (!sendCommand(job, { type: 'vision', entityId })) return
        if (entityId === null) {
            job.vision.state = 'stopping'
            job.visionTimer = setTimeout(() => {
                if (job === call) stop('未能确认停止共享，已断开通话。')
            }, 5000)
        } else {
            job.vision = { state: 'starting', entityId }
            message = '正在连接摄像头…'
        }
        onChange()
    }

    function finishPlayback(job) {
        // Synthesis may finish well before the final scheduled PCM buffer.
        if (call !== job || !job.done || job.audio.playing) return
        job.playing = false
        job.done = false
        message = '可以继续说话'
        display()
    }

    function receive(job, data) {
        if (data instanceof ArrayBuffer) {
            if (!job.ready) return
            if (!job.playing) {
                job.playing = true
                message = '管家正在说话，可随时打断'
                display()
            }
            return job.audio.play(data)
        }
        const event = JSON.parse(data)
        switch (event.type) {
            case 'ready':
                if (job.ready) return
                clearTimeout(job.timer)
                milestone(job, 'done')
                job.ready = true
                message = '已接通，可直接控制设备'
                return onChange()
            case 'vision':
                // An automatic timeout or upstream failure may race with the user's
                // stop. Wait for the explicit stop acknowledgement before restarting.
                if (job.vision?.state === 'stopping' && (event.state !== 'off' || event.message)) return
                if (event.state === 'off' || event.state === 'error') {
                    clearTimeout(job.visionTimer)
                    job.vision = { state: event.state, message: event.message }
                    message = '画面共享已停止'
                } else if (event.state === 'active' && job.vision?.state === 'starting') {
                    job.vision.state = 'active'
                    message = '正在共享画面'
                } else return
                return onChange()
            case 'speech':
                job.audio.interrupt()
                job.playing = false
                job.done = false
                job.notice = ''
                message = '正在听…'
                break
            case 'waiting':
                message = '管家正在思考…'
                break
            case 'lookup':
                message = ({
                    list_cameras: '正在查询可用摄像头…',
                    inspect_camera: '正在查看摄像头…',
                    inspect_cameras: '正在对照多个摄像头…',
                    recall_observation: '正在回顾近期画面…',
                    control_ptz: '正在处理云台指令…',
                    get_weather: '正在查询天气…',
                    get_current_time: '正在查询时间…',
                    calculate: '正在计算…',
                })[event.tool] || '正在查询设备…'
                break
            case 'control':
                message = '正在处理设备指令…'
                break
            case 'control_result':
                message = event.message
                onControlResult(event)
                break
            case 'done':
                job.done = true
                return finishPlayback(job)
            case 'notice':
                // Retain a failed turn's explanation across the following done event.
                job.notice = event.message
                break
            case 'transcript':
                if (event.role === 'assistant' && event.final && !job.playing) {
                    message = '正在合成语音…'
                    display()
                }
                return onTranscript(event)
            case 'error':
                return stop(event.message || '通话中断，请重试。', job.ready)
            default:
                return
        }
        display()
    }

    function send(job, frame) {
        const socket = job.socket
        if (call !== job || !job.ready || job.muted || socket.readyState !== WebSocket.OPEN) return
        if (globalThis.document?.hidden) return interrupt()
        // Do not accumulate a delayed recording if the uplink stalls.
        if (socket.bufferedAmount > 32000) return stop('网络拥堵，通话已断开。')
        try {
            socket.send(frame)
        } catch {
            stop('无法发送语音，请重新连接。')
        }
    }

    async function start(wantsMemory) {
        if (!enabled || call || globalThis.document?.hidden) return
        if (wantsMemory && !memoryStamp && !canEnableMemory) return
        picker?.stop()
        if (!window.isSecureContext || !configured) {
            message = !window.isSecureContext ? '请用 HTTPS 或本机 127.0.0.1 打开看板。'
                : '请配置文字模型和百炼语音服务后重启看板。'
            return display()
        }
        if (!login) {
            message = '登录信息尚未就绪，请刷新后重试。'
            return display()
        }
        const now = performance.now()
        const job = {
            login, remoteStamp, redial, ready: false, muted: false, playing: false,
            voice: picker?.voice, personal: wantsMemory ? login : null, enabling: wantsMemory && !memoryStamp,
            started: now, since: now, phase: 'omni_mic',
        }
        redial = false
        beforeStart()
        job.audio = createAudio({
            prepared,
            onFrame: frame => send(job, frame),
            onDrain: () => finishPlayback(job),
            onError: error => { if (call === job) stop(error.message) },
        })
        call = job
        message = '准备麦克风，请允许使用…'
        display()
        onChange()
        try {
            // Resume audio within the click gesture. A late permission grant must not open a new call.
            if (call !== job) return
            job.timer = setTimeout(() => {
                if (call === job) stop('麦克风准备超时，请确认允许录音后重新拨打。')
            }, 15_000)
            const started = await job.audio.start()
            if (call !== job) return
            clearTimeout(job.timer)
            if (globalThis.document?.hidden) return interrupt()
            if (!started) return stop('无法启动麦克风，请重试。')
            milestone(job, 'omni_auth')
            const url = new URL('/api/voice/realtime', window.location.href)
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
            if (job.voice) url.searchParams.set('voice', job.voice)
            message = job.personal ? '验证通话权限和个人记忆授权…' : '验证通话权限…'
            const failure = job.personal ? '未取得个人记忆授权，请检查记忆中心的设置。' : '未取得通话授权，请重试。'
            display()
            job.access = new AbortController()
            job.timer = setTimeout(() => {
                if (call === job) stop('通话授权超时，请重试。')
            }, 12_000)
            let protocol
            try {
                // The explicit "enable and call" gesture also starts audio. Do
                // not persist the opt-in if the user denied the microphone.
                if (job.enabling) {
                    const saved = await jsonRequest('/api/memories', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ action: 'settings', voiceMemory: true, sessionStamp: job.login }),
                        signal: job.access.signal,
                    })
                    if (call !== job) return
                    if (globalThis.document?.hidden) return interrupt()
                    if (!saved?.ok) return stop('无法开启个人通话，请稍后重试。')
                    onEnableMemory(true)
                    job.enabling = false
                    if (call !== job) return
                    if (memoryStamp !== job.login) return stop(failure)
                }
                // A running pre-v3 server may serve new static files before
                // restart. Never retry a rejected grant on the old path.
                const oldLocal = legacy && !job.personal && !job.remoteStamp
                const result = oldLocal
                    ? await jsonRequest('/api/session', { signal: job.access.signal })
                    : await jsonRequest(job.personal ? '/api/voice/memory-access' : '/api/voice/access', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ sessionStamp: job.login }), signal: job.access.signal,
                    })
                if (call !== job) return
                if (globalThis.document?.hidden) return interrupt()
                clearTimeout(job.timer)
                if (oldLocal) {
                    if (!result?.authenticated || result.sessionStamp !== job.login || result.remote || result.dashboardVersion != null) {
                        return stop('登录或服务版本已变化，请刷新页面。')
                    }
                } else {
                    const format = job.personal ? /^household-memory\.[a-zA-Z0-9_-]{43}$/ : /^household-voice\.[a-zA-Z0-9_-]{43}$/
                    if (result?.ok !== true || !format.test(result.protocol)) return stop(failure)
                    protocol = result.protocol
                }
            } catch (error) {
                if (call !== job) return
                stop(error.message || failure)
                if (error.status === 401) onExpired()
                return
            }
            if (job.personal) url.searchParams.set('personal', '1')
            milestone(job, 'omni_socket')
            const socket = new WebSocket(url.href, protocol)
            job.socket = socket
            socket.binaryType = 'arraybuffer'
            message = '正在连接管家…'
            display()
            socket.onopen = () => {
                if (call !== job || job.ready) return
                milestone(job, null)
                message = '正在连接百炼语音识别…'
                display()
            }
            job.timer = setTimeout(() => {
                if (call === job) stop('通话连接超时，请重试。')
            }, 20_000)
            socket.onmessage = ({ data }) => {
                if (call !== job) return
                try {
                    receive(job, data)
                } catch {
                    stop('通话数据异常，请重新连接。')
                }
            }
            socket.onerror = () => {
                if (call === job) stop(job.ready ? '上次通话已结束，可重新拨打。' : '通话连接失败，请稍后重试。', job.ready)
            }
            socket.onclose = ({ code }) => {
                if (call !== job) return
                stop(code === 4001 ? '登录已结束，请重新登录。' : '上次通话已结束，可重新拨打。', code !== 4001)
                if (code === 4001) onExpired()
            }
        } catch {
            if (call === job) stop('无法启动实时通话，请重试。')
        }
    }

    toggle.addEventListener('click', () => call ? stop() : void start(!onEnableMemory && personal.checked))
    if (onEnableMemory) personal.addEventListener('click', () => void start(true))
    else personal.addEventListener('change', () => {
        if (!call) message = ''
        display()
    })
    mute.addEventListener('click', () => {
        if (!call) return
        call.muted = !call.muted
        call.audio.setMuted?.(call.muted)
        // A cutoff can precede the provider's speech-start event. Discard unfinished input either way.
        if (call.muted && call.ready && !sendCommand(call, { type: 'mute' })) return
        if (call.muted && call.vision?.entityId && call.vision.state !== 'stopping') return shareCamera(null)
        onChange()
    })

    return {
        render, stop, interrupt, prepare, shareCamera,
        get notice() { return message },
        get active() { return Boolean(call) },
        get personal() { return Boolean(call?.personal) },
        get vision() { return call && { ready: call.ready, muted: call.muted, ...call.vision } },
    }
}
