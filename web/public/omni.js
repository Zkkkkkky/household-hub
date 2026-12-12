import { createOmniAudio } from './omni-audio.js'

export function createOmni({ byId, beforeStart, onTranscript, onControlResult, onChange, onExpired, picker, createAudio = createOmniAudio }) {
    const bar = byId('omni-bar')
    const toggle = byId('omni-toggle')
    const label = byId('omni-label')
    const status = byId('omni-status')
    const mute = byId('omni-mute')
    let enabled = false
    let configured = false
    let call = null
    let message = ''

    function display() {
        bar.hidden = !enabled
        bar.dataset.active = String(Boolean(call))
        toggle.disabled = !enabled
        toggle.setAttribute('aria-pressed', String(Boolean(call)))
        label.textContent = call ? '挂断' : '实时通话'
        mute.hidden = !call
        mute.setAttribute('aria-pressed', String(Boolean(call?.muted)))
        mute.textContent = call?.muted ? '取消静音' : '静音'
        const text = call?.muted ? '麦克风已静音' : picker?.notice || message || '通话可直接控制设备，语音将发送至阿里云百炼。'
        if (status.textContent !== text) status.textContent = text
    }

    function render(options) {
        enabled = Boolean(options.enabled)
        configured = Boolean(options.configured)
        if (call && (!enabled || !configured)) return stop()
        if (!enabled) {
            picker?.stop()
            message = ''
        }
        display()
    }

    function stop(reason = '') {
        picker?.stop()
        if (!call) return
        const { audio, socket, timer } = call
        call = null
        clearTimeout(timer)
        audio.stop()
        if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000)
        message = reason
        display()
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
                break
            case 'speech':
                job.audio.interrupt()
                job.playing = false
                message = '正在听…'
                break
            case 'waiting':
                message = '管家正在思考…'
                break
            case 'lookup':
                message = '正在查询设备…'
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
        const job = { ready: false, muted: false, playing: false, voice: picker?.voice }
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
            const socket = new WebSocket(url.href)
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
    mute.addEventListener('click', () => {
        if (!call) return
        call.muted = !call.muted
        display()
    })

    return { render, stop, get active() { return Boolean(call) } }
}
