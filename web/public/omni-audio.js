const playbackRate = 24000

// The AudioWorklet global is per AudioContext. Loading a normal script into
// the page would not prepare this graph. There is no source or mic until dial.
export function prepareOmniAudio() {
    if (!window.isSecureContext || !window.AudioWorkletNode || typeof AudioContext !== 'function') return null
    let context
    let timer
    function release() {
        clearTimeout(timer)
        if (!context) return
        void context.close().catch(() => {})
        context = null
    }
    try {
        context = new AudioContext({ latencyHint: 'interactive' })
        timer = setTimeout(release, 30_000)
        const loaded = Promise.all([context.suspend(), context.audioWorklet.addModule('/omni-capture.js')])
        loaded.catch(release)
        return {
            release,
            take() {
                if (!context) return
                clearTimeout(timer)
                const prepared = { context, loaded }
                context = null
                return prepared
            },
        }
    } catch {
        release()
        return null
    }
}

export function createOmniAudio({ onFrame, onError, onDrain, prepared }) {
    let current = null

    function interrupt() {
        if (!current) return
        for (const source of current.sources) {
            source.onended = null
            source.stop()
            source.disconnect()
        }
        current.sources.clear()
        current.next = 0
    }

    function stop() {
        const job = current
        if (!job) return
        interrupt()
        current = null
        job.cancel()
        if (job.capture) {
            job.capture.port.onmessage = null
            job.capture.port.close()
            job.capture.disconnect()
        }
        job.input?.disconnect()
        job.stream?.getTracks().forEach(track => track.stop())
        if (job.context) {
            job.context.onstatechange = null
            void job.context.close().catch(() => {})
        }
    }

    function fail(job, message) {
        if (current !== job) return
        stop()
        onError(new Error(message))
    }

    async function start() {
        stop()
        const job = { sources: new Set(), next: 0 }
        const canceled = new Promise(resolve => { job.cancel = resolve })
        current = job
        if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
            fail(job, '实时通话需要支持录音的浏览器，请通过 HTTPS 或本机 127.0.0.1 打开。')
            return false
        }
        try {
            // Resume in the user gesture. The device's native sample rate works for both directions.
            const saved = prepared?.take()
            const context = saved?.context ?? new AudioContext({ latencyHint: 'interactive' })
            job.context = context
            const ready = Promise.all([
                context.resume(),
                saved?.loaded ?? context.audioWorklet.addModule('/omni-capture.js'),
                navigator.mediaDevices.getUserMedia({
                    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
                }).then(stream => {
                    if (current !== job) {
                        stream.getTracks().forEach(track => track.stop())
                        return
                    }
                    job.stream = stream
                    for (const track of stream.getAudioTracks()) {
                        track.onended = () => fail(job, '麦克风已断开，请重新开始通话。')
                    }
                }),
            ])
            await Promise.race([ready, canceled])
            if (current !== job) return false
            const capture = new AudioWorkletNode(context, 'omni-capture', {
                channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1],
            })
            job.capture = capture
            capture.onprocessorerror = () => fail(job, '麦克风采集已中断，请重新开始通话。')
            capture.port.onmessage = ({ data }) => {
                if (current === job) onFrame(data)
            }
            job.input = context.createMediaStreamSource(job.stream)
            let input = job.input
            if (context.sampleRate > 16000) {
                const filter = context.createBiquadFilter()
                filter.type = 'lowpass'
                filter.frequency.value = 7200
                filter.Q.value = -3
                input = input.connect(filter)
            }
            input.connect(capture)
            capture.connect(context.destination)
            context.onstatechange = () => {
                if (context.state !== 'running') fail(job, '音频设备已暂停，请重新开始通话。')
            }
            return true
        } catch (error) {
            fail(job, error.name === 'NotAllowedError' ? '请允许浏览器使用麦克风后重新开始通话。'
                : '无法启动实时音频，请检查麦克风和浏览器权限。')
            return false
        }
    }

    function play(pcm) {
        const job = current
        if (!job?.capture) return
        const { context } = job
        if (!(pcm instanceof ArrayBuffer) || !pcm.byteLength || pcm.byteLength % 2) {
            return fail(job, '收到的通话音频不完整，请重新开始通话。')
        }
        const duration = pcm.byteLength / (2 * playbackRate)
        if (Math.max(0, job.next - context.currentTime) + duration > 60 || job.sources.size >= 2048) {
            return fail(job, '通话音频积压，请重新开始通话。')
        }
        try {
            const data = new DataView(pcm)
            const buffer = context.createBuffer(1, pcm.byteLength / 2, playbackRate)
            const channel = buffer.getChannelData(0)
            for (let i = 0; i < channel.length; i++) channel[i] = data.getInt16(i * 2, true) / 32768
            const source = context.createBufferSource()
            source.buffer = buffer
            source.connect(context.destination)
            source.onended = () => {
                job.sources.delete(source)
                source.disconnect()
                if (current === job && !job.sources.size) onDrain?.()
            }
            // Absorb short gaps in network delivery without accumulating delay per packet.
            const at = job.next > context.currentTime ? job.next : context.currentTime + 0.04
            source.start(at)
            job.sources.add(source)
            job.next = at + duration
        } catch {
            fail(job, '无法播放管家语音，请检查音频设备。')
        }
    }

    function setMuted(muted) {
        for (const track of current?.stream?.getAudioTracks() ?? []) track.enabled = !muted
    }

    return { start, play, interrupt, stop, setMuted, get playing() { return Boolean(current?.sources.size) } }
}
