// Let Web Audio downsample with an anti-aliasing filter before encoding PCM.
async function encodeSpeech(samples, rate) {
    const length = Math.floor(samples.length * 16000 / rate)
    if (length < 4000) throw new Error('录音太短，请再说一次。')
    const context = new OfflineAudioContext(1, length, 16000)
    const source = context.createBufferSource()
    source.buffer = context.createBuffer(1, samples.length, rate)
    source.buffer.copyToChannel(samples, 0)
    source.connect(context.destination)
    source.start()
    const audio = (await context.startRendering()).getChannelData(0)
    const pcm = new DataView(new ArrayBuffer(length * 2))
    for (let i = 0; i < length; i++) {
        pcm.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(audio[i] * 32768))), true)
    }
    return pcm.buffer
}

function releaseMic(job) {
    clearInterval(job.timer)
    job.stream?.getTracks().forEach(track => track.stop())
    job.stream = null
    if (job.node) {
        job.node.port.onmessage = null
        job.node.disconnect()
    }
    job.node = null
    void job.context?.close().catch(() => {})
    job.context = null
}

export function createVoice({ byId, jsonRequest, renderSession, onExpired, lineIcon }) {
    const mic = byId('voice-mic')
    const auto = byId('voice-auto')
    const input = byId('message')
    const feedback = byId('voice-feedback')
    const status = byId('voice-status')
    const cancel = byId('voice-cancel')
    const synth = window.speechSynthesis
    let active = null
    let reading = null
    let installed = false

    function notice(text) {
        status.textContent = text
        cancel.textContent = active ? '取消' : '关闭'
        feedback.hidden = !text
    }

    function render(enabled, configured) {
        installed = configured
        auto.disabled = !enabled || Boolean(active)
        mic.disabled = !enabled || Boolean(active && !active.recording)
        mic.setAttribute('aria-pressed', String(Boolean(active?.recording)))
        mic.title = active?.recording ? '结束录音并识别' : '本地听写'
        mic.setAttribute('aria-label', mic.title)
        input.readOnly = Boolean(active)
    }

    function finish(text = '') {
        const job = active
        active = null
        if (job) {
            clearTimeout(job.timeout)
            job.controller.abort()
            releaseMic(job)
            renderSession()
        }
        notice(text)
    }

    async function transcribe(job, samples) {
        if (job !== active) return
        const rate = job.context.sampleRate
        releaseMic(job)
        job.recording = false
        renderSession()
        notice('正在本机识别…')
        job.timeout = setTimeout(() => finish('语音识别超时，请重试。'), 20_000)
        try {
            const body = await encodeSpeech(samples, rate)
            if (job !== active) return
            const result = await jsonRequest('/api/voice/transcribe', {
                method: 'POST',
                headers: { 'Content-Type': 'audio/pcm;rate=16000;channels=1' },
                body,
                signal: job.controller.signal,
            })
            if (job !== active) return
            const text = result?.text?.trim()
            if (!text) return finish('没有听清，请再说一次。')
            const draft = input.value + text
            if (draft.length > input.maxLength) return finish('加上录音内容后超出字数限制，请缩短后重试。')
            input.value = draft
            input.scrollTop = input.scrollHeight
            finish('已填入输入框，请核对后发送。')
        } catch (error) {
            if (job !== active) return
            if (error.status === 401) return onExpired()
            finish(error.message)
        }
    }

    async function begin() {
        stopReading()
        if (!window.isSecureContext) return notice('手机请用 HTTPS 打开管家，本机可用 127.0.0.1。')
        if (!installed) return notice('尚未安装本机语音模型，请查看项目 README。')
        if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode || !window.OfflineAudioContext) {
            return notice('浏览器不支持录音，请换用新版浏览器或打字。')
        }
        const job = { controller: new AbortController() }
        active = job
        renderSession()
        notice('请允许使用麦克风…')
        try {
            const context = new AudioContext()
            job.context = context
            await Promise.all([
                context.resume(),
                context.audioWorklet.addModule('/voice-capture.js'),
                navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } }).then(stream => {
                    if (active === job) job.stream = stream
                    else stream.getTracks().forEach(track => track.stop())
                }),
            ])
            if (job !== active) return
            const node = new AudioWorkletNode(context, 'voice-capture')
            job.node = node
            node.port.onmessage = event => void transcribe(job, event.data)
            node.onprocessorerror = () => {
                if (active === job) finish('录音中断，请重试。')
            }
            context.createMediaStreamSource(job.stream).connect(node)
            node.connect(context.destination)
            job.recording = true
            renderSession()
            let seconds = 0
            notice('正在听，请说话。点停止结束录音。')
            job.timer = setInterval(() => {
                if (++seconds > 30) return finish('录音中断，请重试。')
                notice(`录音中 · ${seconds} / 30 秒，点停止结束。`)
            }, 1000)
        } catch (error) {
            if (job !== active) return
            finish(error.name === 'NotAllowedError' ? '麦克风权限被拒绝，请在浏览器中允许录音。'
                : '无法使用麦克风，请检查设备和浏览器权限。')
        }
    }

    mic.addEventListener('click', () => {
        if (!active) return void begin()
        if (!active.recording) return
        active.recording = false
        active.node.port.postMessage('stop')
        mic.disabled = true
    })
    cancel.addEventListener('click', () => finish())

    function localVoice() {
        const voices = synth?.getVoices().filter(voice => voice.localService && /^(zh|cmn)(?:[-_]|$)/i.test(voice.lang)) ?? []
        return voices.find(voice => /CN|Hans/i.test(voice.lang)) ?? voices[0]
    }
    // Some browsers start loading their voice list only after this first call.
    synth?.getVoices()

    function setReading(button, playing) {
        button.title = playing ? '停止朗读' : '朗读'
        button.setAttribute('aria-label', button.title)
        button.setAttribute('aria-pressed', String(playing))
        button.textContent = ''
        button.append(lineIcon(playing ? 'M6 6h12v12H6z' : 'M3 9h4l5-4v14l-5-4H3zM16 9q3 3 0 6m3-9q6 6 0 12'))
    }

    function stopReading() {
        if (!reading) return
        const last = reading
        reading = null
        setReading(last.button, false)
        synth.cancel()
    }

    function play(button, answer) {
        if (active || document.hidden || auto.disabled || !button.getClientRects().length) return
        const stopping = reading?.button === button
        stopReading()
        if (stopping) return
        const voice = localVoice()
        if (!voice) return notice('未找到本地中文语音，请先在系统设置中安装。')
        const playback = { button }
        reading = playback
        setReading(button, true)
        function end(event) {
            if (reading !== playback) return
            reading = null
            setReading(button, false)
            if (event.type === 'error') notice('朗读未完成，请点回复旁的「朗读」重试。')
        }
        try {
            const utterance = new SpeechSynthesisUtterance(answer)
            utterance.voice = voice
            utterance.lang = voice.lang
            utterance.onend = utterance.onerror = end
            synth.speak(utterance)
        } catch {
            end({ type: 'error' })
        }
    }

    auto.addEventListener('click', () => {
        const enabled = auto.getAttribute('aria-pressed') !== 'true'
        if (enabled && !localVoice()) return notice('未找到本地中文语音，请先在系统设置中安装。')
        auto.setAttribute('aria-pressed', String(enabled))
        if (!enabled) stopReading()
        if (!active) notice(enabled ? '将自动朗读管家的新回复。' : '已关闭自动朗读。')
    })

    function addReply(item, answer, fresh = false) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'voice-action'
        setReading(button, false)
        button.addEventListener('click', () => play(button, answer))
        item.querySelector('.chat-role').append(button)
        if (fresh && auto.getAttribute('aria-pressed') === 'true') play(button, answer)
    }

    function stop() {
        finish()
        stopReading()
    }

    return { render, addReply, stop, get busy() { return Boolean(active) } }
}
