// Only getUserMedia failures describe microphone access. Web Audio can fail
// independently, even after the user has already granted permission.
class MicrophoneError extends Error {}

function inAndroidApp() {
    return navigator.userAgent?.includes('HouseholdAndroid/1')
}

export async function requestMicrophone(job, isCurrent, { autoGainControl, onDisconnect } = {}) {
    const audio = { channelCount: 1, echoCancellation: true, noiseSuppression: true }
    if (autoGainControl !== undefined) audio.autoGainControl = autoGainControl
    let stream
    try {
        stream = await navigator.mediaDevices.getUserMedia({ audio })
    } catch (error) {
        switch (error?.name) {
            case 'NotAllowedError':
            case 'SecurityError':
                throw new MicrophoneError(inAndroidApp()
                    ? '麦克风权限被拒绝。请在手机设置 → 应用 → 家庭管家 → 权限中允许使用麦克风。'
                    : '麦克风权限被拒绝。请在浏览器的网站设置中允许使用麦克风。')
            case 'NotFoundError':
            case 'OverconstrainedError':
                throw new MicrophoneError('未找到可用的麦克风，请检查录音设备或断开外接耳机后重试。')
            case 'NotReadableError':
            case 'AbortError':
                throw new MicrophoneError(inAndroidApp()
                    ? '麦克风启动失败。请结束其他通话或录音，确认手机已开启麦克风访问，并更新家庭管家。'
                    : '麦克风启动失败。请结束其他通话或录音，检查系统麦克风设置后重试。')
            default:
                throw new MicrophoneError('麦克风无法启动，请检查系统录音设置后重试。')
        }
    }
    // Never attach a late permission result after release, cancellation or logout.
    if (!isCurrent()) return stream.getTracks().forEach(track => track.stop())
    job.stream = stream
    if (onDisconnect) {
        for (const track of stream.getAudioTracks()) track.onended = onDisconnect
    }
    // Android can suspend audio while its permission prompt is visible.
    if (job.context.state === 'suspended') return job.context.resume()
}

export function recordingFailure(error) {
    if (error instanceof MicrophoneError) return error.message
    return inAndroidApp()
        ? '录音组件启动失败，请重新打开家庭管家。如仍失败，请更新 Android 系统 WebView。'
        : '录音组件启动失败，请刷新页面或更新浏览器后重试。'
}

// Let Web Audio downsample with an anti-aliasing filter before encoding PCM.
async function encodeSpeech(samples, rate) {
    const length = Math.floor(samples.length * 16000 / rate)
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

function stopTracks(job) {
    job.stream?.getTracks().forEach(track => {
        track.onended = null
        track.stop()
    })
    job.stream = null
}

function releaseMic(job) {
    clearInterval(job.timer)
    stopTracks(job)
    if (job.node) {
        job.node.port.onmessage = null
        job.node.port.close()
        job.node.disconnect()
        job.node = null
    }
    void job.context?.close().catch(() => {})
    job.context = null
}

export function createVoice({ byId, jsonRequest, renderSession, onExpired, onText, beforeStart, onRelease, getSessionStamp }) {
    const mic = byId('voice-mic')
    const feedback = byId('voice-feedback')
    const status = byId('voice-status')
    const cancel = byId('voice-cancel')
    let active = null
    let configured = false

    function notice(text) {
        status.textContent = text
        cancel.textContent = active ? '取消' : '关闭'
        feedback.hidden = !text
    }

    function finish(text = '') {
        const job = active
        active = null
        if (job) {
            clearTimeout(job.timeout)
            job.controller.abort()
            releaseMic(job)
            if (job.source === 'pointer' && mic.hasPointerCapture?.(job.id)) mic.releasePointerCapture(job.id)
            renderSession()
        }
        notice(text)
    }

    function current(job) {
        if (job !== active) return false
        if (document.hidden || getSessionStamp() !== job.stamp) {
            finish()
            return false
        }
        return true
    }

    function render(enabled, available) {
        configured = available
        if (active && (!enabled || !available || document.hidden || getSessionStamp() !== active.stamp)) finish()
        mic.disabled = !enabled || Boolean(active && !active.held)
        mic.setAttribute('aria-pressed', String(Boolean(active?.held)))
        mic.setAttribute('aria-label', active?.held ? '松开发送，上滑取消' : '按住说话，松开发送')
    }

    async function recognize(job, samples) {
        if (samples.length < job.rate / 4) return finish('录音太短，请再说一次。')
        let text
        try {
            const body = await encodeSpeech(samples, job.rate)
            if (!current(job)) return
            const result = await jsonRequest('/api/voice/recognize', {
                method: 'POST',
                headers: {
                    'Content-Type': 'audio/pcm;rate=16000;channels=1',
                    'X-Dashboard-Session': job.stamp,
                },
                body,
                signal: job.controller.signal,
            })
            if (!current(job)) return
            text = typeof result?.text === 'string' ? result.text.trim() : ''
            if (!/[\p{L}\p{N}]/u.test(text)) return finish('没有听清，请再说一次。')
        } catch (error) {
            if (!current(job)) return
            if (error.status === 401) {
                finish()
                return onExpired()
            }
            return finish(error.status && error.message ? error.message : '语音识别失败，请重试。')
        }
        finish()
        onText(text)
    }

    function hint(job) {
        if (job.cancelled) return notice('松开取消发送，下滑返回。')
        const action = job.source === 'keyboard' ? '松开空格发送，Esc 取消' : '松开发送，上滑取消'
        if (job.samples) return notice('已录满 30 秒，' + action)
        if (!job.node) return notice('正在准备麦克风，请按住并允许录音…')
        notice('录音中 · ' + job.seconds + ' / 30 秒，' + action)
    }

    async function begin(source, id, originY = 0) {
        if (mic.disabled || active || document.hidden) return
        if (!window.isSecureContext) return notice('手机请用 HTTPS 打开管家，本机可用 127.0.0.1。')
        if (!configured) return notice('尚未配置语音识别，请先配置百炼语音服务。')
        if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode || !window.OfflineAudioContext) {
            return notice('浏览器不支持录音，请换用新版浏览器或打字。')
        }
        const stamp = getSessionStamp()
        if (!stamp) return notice('登录信息尚未就绪，请重新登录。')
        beforeStart()
        const job = { source, id, originY, stamp, held: true, seconds: 0, controller: new AbortController() }
        active = job
        try {
            if (source === 'pointer') mic.setPointerCapture(id)
            renderSession()
            if (!current(job)) return
            hint(job)
            job.timeout = setTimeout(() => {
                if (current(job)) finish('麦克风准备超时，请检查录音权限后再按住说话。')
            }, 15_000)
            const context = new AudioContext()
            job.context = context
            job.rate = context.sampleRate
            await Promise.all([
                context.resume(),
                context.audioWorklet.addModule('/voice-capture.js'),
                requestMicrophone(job, () => current(job)),
            ])
            if (!current(job)) return
            clearTimeout(job.timeout)
            const node = new AudioWorkletNode(context, 'voice-capture')
            job.node = node
            node.port.onmessage = ({ data }) => {
                if (!current(job) || job.node !== node) return
                releaseMic(job)
                // The worklet stops automatically at 30 seconds. Only a release can submit.
                if (!job.held) return void recognize(job, data)
                job.samples = data
                hint(job)
                // Discard the in-memory recording if the OS never delivers the release.
                job.timeout = setTimeout(() => {
                    if (current(job)) finish('未收到松手操作，录音已取消。')
                }, 30_000)
            }
            const interrupted = () => {
                if (active === job && job.node === node) finish('录音中断，请重试。')
            }
            node.onprocessorerror = interrupted
            for (const track of job.stream.getTracks()) track.onended = interrupted
            context.createMediaStreamSource(job.stream).connect(node)
            node.connect(context.destination)
            hint(job)
            job.timer = setInterval(() => {
                if (++job.seconds > 30) return interrupted()
                hint(job)
            }, 1000)
        } catch (error) {
            if (!current(job)) return
            finish(recordingFailure(error))
        }
    }

    function release(job) {
        if (!current(job)) return
        if (job.cancelled) return finish('已取消发送。')
        if (!job.node && !job.samples) return finish('麦克风还没准备好，请再按住说话。')
        job.held = false
        clearTimeout(job.timeout)
        clearInterval(job.timer)
        stopTracks(job)
        onRelease?.()
        renderSession()
        if (!current(job)) return
        notice('正在识别语音…')
        job.timeout = setTimeout(() => finish('语音识别超时，请重试。'), 20_000)
        if (job.samples) return void recognize(job, job.samples)
        job.node.port.postMessage('stop')
    }

    function move(clientY) {
        const cancelled = active.originY - clientY >= 48
        if (cancelled === active.cancelled) return
        active.cancelled = cancelled
        hint(active)
    }

    // A phone can cancel the synthetic pointer during a long press while the
    // original touch is still down. Track just one event stream per hold.
    function held(source, id) {
        return active?.held && active.source === source && active.id === id
    }

    function heldTouch(event) {
        return Array.from(event.changedTouches).find(touch => held('touch', touch.identifier))
    }

    mic.addEventListener('touchstart', event => {
        if (event.cancelable) event.preventDefault()
        if (active || event.touches.length !== 1) return
        const touch = event.changedTouches[0]
        if (touch) void begin('touch', touch.identifier, touch.clientY)
    }, { passive: false })
    mic.addEventListener('touchmove', event => {
        const touch = heldTouch(event)
        if (!touch) return
        if (event.cancelable) event.preventDefault()
        move(touch.clientY)
    }, { passive: false })
    mic.addEventListener('touchend', event => {
        const touch = heldTouch(event)
        if (!touch) return
        if (event.cancelable) event.preventDefault()
        move(touch.clientY)
        release(active)
    }, { passive: false })
    mic.addEventListener('touchcancel', event => {
        if (heldTouch(event)) finish('触摸已中断，录音未发送。请重新按住说话。')
    })
    mic.addEventListener('contextmenu', event => event.preventDefault())
    mic.addEventListener('pointerdown', event => {
        if (event.pointerType === 'touch' && 'ontouchstart' in window) return
        if (event.button !== 0 || !event.isPrimary) return
        event.preventDefault()
        void begin('pointer', event.pointerId, event.clientY)
    })
    mic.addEventListener('pointermove', event => {
        if (held('pointer', event.pointerId)) move(event.clientY)
    })
    mic.addEventListener('pointerup', event => {
        if (!held('pointer', event.pointerId)) return
        move(event.clientY)
        release(active)
    })
    for (const type of ['pointercancel', 'lostpointercapture']) {
        mic.addEventListener(type, event => {
            if (held('pointer', event.pointerId)) finish('录音已中断，请重新按住说话。')
        })
    }
    mic.addEventListener('keydown', event => {
        if (event.key === 'Escape' && active) return finish()
        if (event.code !== 'Space' && event.key !== ' ') return
        event.preventDefault()
        if (!event.repeat) void begin('keyboard')
    })
    mic.addEventListener('keyup', event => {
        if (event.code !== 'Space' && event.key !== ' ') return
        event.preventDefault()
        if (held('keyboard')) release(active)
    })
    mic.addEventListener('blur', () => { if (held('keyboard')) finish() })
    window.addEventListener('blur', () => {
        // A visible page can lose focus to a microphone prompt. Native touch
        // cancellation, visibilitychange and pagehide still stop recording.
        if (active?.held && (active.source !== 'touch' || document.hidden)) finish()
    })
    cancel.addEventListener('click', () => finish())

    return { render, stop: () => finish(), get busy() { return Boolean(active) }, notice }
}
