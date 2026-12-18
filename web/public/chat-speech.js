const sampleRate = 24000
const blockBytes = sampleRate / 10 * 2 // 100 ms of mono PCM16LE
const maxQueued = 120
const unlockHint = '无法启动语音播放，请检查设备音量和浏览器的音频权限。'

function isPcm(type) {
    const [format, ...params] = (type || '').toLowerCase().replace(/\s/g, '').split(';')
    return format === 'audio/pcm' && params.includes('rate=24000') && params.includes('channels=1')
}

export function createChatSpeech({ getVoice, getSessionStamp, onError, onExpired, onChange }) {
    let context
    let unlocked
    let current

    function finish(job, success, message) {
        if (current !== job) return
        current = null
        clearTimeout(job.timer)
        globalThis.document?.removeEventListener?.('visibilitychange', visibility)
        if (!success) {
            job.controller.abort()
            void job.reader?.cancel().catch(() => {})
            for (const source of job.sources) {
                source.onended = null
                source.stop()
                source.disconnect()
            }
            job.sources.clear()
            job.resume?.()
        }
        job.resolve(success)
        onChange?.(false)
        if (message) onError(message)
    }

    function stop() {
        if (current) finish(current, false)
    }

    function visibility() {
        if (document.hidden) stop()
    }

    function dispose() {
        stop()
        if (!context) return
        context.onstatechange = null
        void context.close().catch(() => {})
        context = null
        unlocked = null
    }

    // Mobile browsers require creation/resume in the user gesture, before waiting for chat.
    function enableGesture() {
        const Audio = globalThis.AudioContext ?? globalThis.webkitAudioContext
        if (!Audio) {
            onError('浏览器不支持语音播放，请使用新版浏览器。')
            return false
        }
        if (context?.state === 'closed') dispose()
        try {
            context ??= new Audio({ latencyHint: 'interactive' })
            const audio = context
            audio.onstatechange = () => {
                if (audio === context && current && audio.state !== 'running') {
                    finish(current, false, '音频设备已暂停，请重新开启语音播放。')
                }
            }
            unlocked = audio.resume().then(() => audio.state === 'running', () => false)
            return true
        } catch {
            dispose()
            onError(unlockHint)
            return false
        }
    }

    function active(job) {
        if (current !== job) return false
        if (globalThis.document?.hidden || job.sessionStamp !== getSessionStamp()) {
            stop()
            return false
        }
        return true
    }

    function deadline(job) {
        clearTimeout(job.timer)
        job.timer = setTimeout(() => finish(job, false, '语音播放超时，请稍后再试。'), 50_000)
    }

    function enqueue(job, bytes) {
        const samples = bytes.byteLength / 2
        const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        const buffer = context.createBuffer(1, samples, sampleRate)
        const channel = buffer.getChannelData(0)
        for (let i = 0; i < samples; i++) channel[i] = data.getInt16(i * 2, true) / 32768
        const source = context.createBufferSource()
        source.buffer = buffer
        source.connect(context.destination)
        source.onended = () => {
            source.disconnect()
            job.sources.delete(source)
            job.resume?.()
            if (job.eof && !job.sources.size) finish(job, true)
        }
        const at = job.next > context.currentTime ? job.next : context.currentTime + 0.04
        source.start(at)
        job.next = at + samples / sampleRate
        job.sources.add(source)
    }

    async function play(job, speechId) {
        if (!(await unlocked) || context?.state !== 'running') return finish(job, false, unlockHint)
        if (!active(job)) return
        const { sessionStamp, controller } = job
        const response = await fetch('/api/voice/synthesize', {
            method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
            headers: { 'Content-Type': 'application/json', 'X-Dashboard-Session': sessionStamp },
            body: JSON.stringify({ speechId, voice: getVoice() || undefined, sessionStamp }),
            signal: controller.signal,
        })
        if (!active(job)) return
        if (response.status === 401) {
            stop()
            return onExpired()
        }
        if (!response.ok) {
            const message = response.status === 429 ? '语音服务繁忙，请稍后再试。'
                : response.status === 410 ? '本条回复的语音已过期，请查看文字。'
                : '无法合成语音，请查看文字并检查语音服务配置。'
            return finish(job, false, message)
        }
        if (!response.body || !isPcm(response.headers.get('Content-Type'))) {
            return finish(job, false, '语音格式不正确，请查看文字回复。')
        }
        // HTTP chunks can split even a single sample. Accumulate into fixed-size
        // blocks so tiny network packets cannot exhaust the audio node queue.
        const reader = job.reader = response.body.getReader()
        const block = new Uint8Array(blockBytes)
        let size = 0
        try {
            while (active(job)) {
                deadline(job)
                const { done, value } = await reader.read()
                if (!active(job)) return
                if (done) {
                    if (size % 2 || (!size && !job.next)) return finish(job, false, '收到的语音不完整，请查看文字回复。')
                    if (size) enqueue(job, block.subarray(0, size))
                    job.eof = true
                    if (!job.sources.size) finish(job, true)
                    return
                }
                for (let offset = 0; offset < value.length;) {
                    const count = Math.min(value.length - offset, block.length - size)
                    block.set(value.subarray(offset, offset + count), size)
                    offset += count
                    size += count
                    if (size < block.length) continue
                    enqueue(job, block)
                    size = 0
                    if (job.sources.size >= maxQueued) {
                        // Apply backpressure until playback frees a slot, even within a large chunk.
                        await new Promise(resolve => { job.resume = resolve })
                        job.resume = null
                        if (!active(job)) return
                        deadline(job)
                    }
                }
            }
        } finally {
            job.reader = null
            reader.releaseLock()
        }
    }

    function speak(speechId) {
        stop()
        const sessionStamp = getSessionStamp()
        if (!speechId || !sessionStamp || globalThis.document?.hidden) return Promise.resolve(false)
        const job = { sessionStamp, controller: new AbortController(), sources: new Set(), next: 0 }
        const result = new Promise(resolve => { job.resolve = resolve })
        current = job
        deadline(job)
        globalThis.document?.addEventListener?.('visibilitychange', visibility)
        onChange?.(true)
        void play(job, speechId).catch(() => finish(job, false, '语音播放中断，请查看文字并检查网络或音频设备。'))
        return result
    }

    return { enableGesture, speak, stop, dispose, get playing() { return Boolean(current) } }
}
