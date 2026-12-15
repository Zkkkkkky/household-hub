import { createOmniAudio } from './omni-audio.js'

export function createOmni({ byId, beforeStart, onTranscript, onControlResult, onChange, onExpired, picker, jsonRequest, createAudio = createOmniAudio }) {
    const bar = byId('omni-bar')
    const toggle = byId('omni-toggle')
    const label = byId('omni-label')
    const status = byId('omni-status')
    const mute = byId('omni-mute')
    const memory = byId('omni-memory')
    const personal = byId('omni-personal')
    let enabled = false
    let configured = false
    let memoryStamp = null
    let call = null
    let message = ''

    function display() {
        bar.hidden = !enabled
        bar.dataset.active = String(Boolean(call))
        toggle.disabled = !enabled
        toggle.setAttribute('aria-pressed', String(Boolean(call)))
        label.textContent = call ? '挂断' : '实时通话'
        mute.hidden = !call
        memory.hidden = Boolean(call) || !memoryStamp
        personal.disabled = memory.hidden
        if (memory.hidden) personal.checked = false
        mute.setAttribute('aria-pressed', String(Boolean(call?.muted)))
        mute.textContent = call?.muted ? '取消静音' : '静音'
        const disclosure = personal.checked ? '通话可直接控制设备，语音、相关记忆和近期话题会发送至阿里云百炼。'
            : '通话可直接控制设备，语音和相关共享记忆会发送至阿里云百炼。'
        const statusText = call?.muted ? '麦克风已静音' : picker?.notice || message || disclosure
        const text = call?.personal && call.ready ? '个人记忆已启用 · ' + statusText : statusText
        if (status.textContent !== text) status.textContent = text
    }

    function render(options) {
        enabled = Boolean(options.enabled)
        configured = Boolean(options.configured)
        const stamp = enabled && configured && options.voiceMemory && options.sessionStamp || null
        if (stamp !== memoryStamp) personal.checked = false
        memoryStamp = stamp
        if (call && (!enabled || !configured)) return stop()
        if (call?.personal && call.personal !== memoryStamp) return stop('个人记忆授权已变化，通话已断开。')
        if (!enabled) {
            picker?.stop()
            message = ''
        }
        display()
    }

    function stop(reason = '') {
        picker?.stop()
        personal.checked = false
        if (!call) {
            message = ''
            return display()
        }
        const { audio, socket, timer, access } = call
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

    // Only request a known HA camera by ID. The browser never relays image data.
    function shareCamera(entityId) {
        if (!call?.ready || call.vision?.state === 'stopping') return
        if (entityId === null ? !call.vision?.entityId
            : call.muted || call.vision?.entityId || !/^camera\.[a-z0-9_]+$/.test(entityId)) return
        const job = call
        try {
            if (job.socket.readyState !== WebSocket.OPEN || job.socket.bufferedAmount > 32000) {
                return stop('网络异常，通话已断开。')
            }
            job.socket.send(JSON.stringify({ type: 'vision', entityId }))
            if (entityId === null) {
                job.vision.state = 'stopping'
                job.visionTimer = setTimeout(() => {
                    if (job === call) stop('未能确认停止共享，已断开通话。')
                }, 5000)
            } else {
                job.vision = { state: 'starting', entityId }
                message = '正在连接摄像头…'
            }
        } catch {
            return stop('无法切换画面共享，已断开通话。')
        }
        onChange()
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
                clearTimeout(job.timer)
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
                message = '正在听…'
                break
            case 'waiting':
                message = '管家正在思考…'
                break
            case 'lookup':
                message = ({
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
                job.playing = false
                message = '可以继续说话'
                break
            case 'transcript':
                return onTranscript(event)
            case 'error':
                return stop(event.message || '通话中断，请重试。')
            default:
                return
        }
        display()
    }

    function send(job, frame) {
        const socket = job.socket
        if (call !== job || !job.ready || job.muted || socket.readyState !== WebSocket.OPEN) return
        // Do not accumulate a delayed recording if the uplink stalls.
        if (socket.bufferedAmount > 32000) return stop('网络拥堵，通话已断开。')
        try {
            socket.send(frame)
        } catch {
            stop('无法发送语音，请重新连接。')
        }
    }

    async function start() {
        if (!enabled || call) return
        picker?.stop()
        if (!window.isSecureContext || !configured) {
            message = !window.isSecureContext ? '请用 HTTPS 或本机 127.0.0.1 打开看板。'
                : '请配置百炼 API Key 和业务空间 ID 后重启看板'
            return display()
        }
        beforeStart()
        const job = { ready: false, muted: false, playing: false, voice: picker?.voice, personal: personal.checked ? memoryStamp : null }
        job.audio = createAudio({
            onFrame: frame => send(job, frame),
            onError: error => { if (call === job) stop(error.message) },
        })
        call = job
        message = '请允许使用麦克风…'
        display()
        onChange()
        try {
            // Resume audio within the click gesture. A late permission grant must not open a new call.
            if (call !== job) return
            const started = await job.audio.start()
            if (call !== job) return
            if (!started) return stop('无法启动麦克风，请重试。')
            const url = new URL('/api/voice/realtime', window.location.href)
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
            if (job.voice) url.searchParams.set('voice', job.voice)
            let protocol
            if (job.personal) {
                message = '正在确认本次个人记忆授权…'
                display()
                job.access = new AbortController()
                job.timer = setTimeout(() => {
                    if (call === job) stop('个人记忆授权超时，请重试。')
                }, 12_000)
                try {
                    const result = await jsonRequest('/api/voice/memory-access', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ sessionStamp: job.personal }), signal: job.access.signal,
                    })
                    if (call !== job) return
                    clearTimeout(job.timer)
                    if (result?.ok !== true || !/^household-memory\.[a-zA-Z0-9_-]{43}$/.test(result.protocol)) {
                        return stop('未取得个人记忆授权，请检查记忆中心的设置。')
                    }
                    protocol = result.protocol
                } catch (error) {
                    if (call !== job) return
                    stop(error.message || '未取得个人记忆授权，请检查记忆中心的设置。')
                    if (error.status === 401) onExpired()
                    return
                }
                url.searchParams.set('personal', '1')
            }
            const socket = new WebSocket(url.href, protocol)
            job.socket = socket
            socket.binaryType = 'arraybuffer'
            message = '正在连接阿里云百炼…'
            display()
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
                if (call === job) stop('通话连接失败，请稍后重试。')
            }
            socket.onclose = ({ code }) => {
                if (call !== job) return
                stop(code === 1000 ? '' : '通话已断开，请重新连接。')
                if (code === 4001) onExpired()
            }
        } catch {
            if (call === job) stop('无法启动实时通话，请重试。')
        }
    }

    toggle.addEventListener('click', () => call ? stop() : void start())
    personal.addEventListener('change', () => {
        if (!call) message = ''
        display()
    })
    mute.addEventListener('click', () => {
        if (!call) return
        call.muted = !call.muted
        if (call.muted && call.vision?.entityId && call.vision.state !== 'stopping') return shareCamera(null)
        onChange()
    })

    return {
        render, stop, shareCamera,
        get notice() { return message },
        get active() { return Boolean(call) },
        get vision() { return call && { ready: call.ready, muted: call.muted, ...call.vision } },
    }
}
