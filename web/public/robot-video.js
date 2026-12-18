const hints = {
    setup: '请在本机 Home Assistant 添加 ECOVACS Live View。科沃斯账号和视频 PIN 仅在 Home Assistant 中填写。',
    unmatched: '未能匹配这台机器人的摄像头。请在 Home Assistant 核对 ECOVACS Live View 绑定的设备后刷新。',
    unavailable: '机器人摄像头暂不可用，请检查设备连接后刷新。',
    busy: '机器人正在工作或摄像头正在使用中，请稍后刷新。',
    ready: '点击后开启机器人摄像头，每次最多查看 5 分钟。关闭详情或切到后台会停止播放。',
}

// A read can split any header or JPEG, or contain several complete frames.
export async function* jpegFrames(body) {
    const reader = body.getReader()
    const header = new Uint8Array(256)
    const view = new DataView(header.buffer)
    const decoder = new TextDecoder()
    let frame = null
    let used = 0
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) return
            for (let offset = 0; offset < value.length;) {
                if (!frame) {
                    if (used === header.length) throw new Error('Invalid frame header')
                    header[used++] = value[offset++]
                    if (used < 4 || view.getUint32(used - 4) !== 0x0d0a0d0a) continue
                    const text = decoder.decode(header.subarray(0, used))
                    const match = /^--frame\r\nContent-Type: *image\/jpeg\r\nContent-Length: *(\d{1,7})\r\n\r\n$/i.exec(text)
                    const length = Number(match?.[1])
                    if (!length || length > 4 * 1024 * 1024) throw new Error('Invalid frame length')
                    frame = new Uint8Array(length + 2)
                    used = 0
                    continue
                }
                const count = Math.min(frame.length - used, value.length - offset)
                frame.set(value.subarray(offset, offset + count), used)
                offset += count
                used += count
                if (used < frame.length) continue
                if (frame[used - 2] !== 13 || frame[used - 1] !== 10) throw new Error('Invalid frame ending')
                yield new Blob([frame.subarray(0, used - 2)], { type: 'image/jpeg' })
                frame = null
                used = 0
            }
        }
    } finally {
        reader.releaseLock()
    }
}

export function createRobotVideo(byId, beforePlay, refreshDevices, sessionStamp) {
    const dialog = byId('device-dialog')
    const page = dialog.ownerDocument
    const section = byId('robot-video')
    const toggle = byId('robot-video-toggle')
    const setup = byId('robot-video-setup')
    const live = byId('robot-video-live')
    const status = byId('robot-video-status')
    const canvas = byId('robot-video-frame')
    let target = null
    let stream = null
    let stoppedId = null
    let checks = 0
    let refreshTimer
    const checkDelays = [0, 1000, 3000, 5000]

    function show(button, message) {
        toggle.textContent = button
        toggle.hidden = !button
        status.textContent = message
        status.hidden = !message
        canvas.hidden = live.hidden = Boolean(message)
    }

    function stop(message) {
        if (!stream) return
        stoppedId = stream.id
        checks = 0
        stream.controller.abort()
        clearTimeout(stream.wait)
        clearTimeout(stream.limit)
        stream = null
        canvas.width = canvas.height = 0
        show('查看实时画面', message || hints.ready)
    }

    // The cached device list can still show our own session as busy after closing.
    // Recheck only that robot, without replaying the camera POST or polling unrelated jobs.
    function recheckBusy() {
        clearTimeout(refreshTimer)
        if (!refreshDevices || target?.status !== 'busy' || target.vacuumId !== stoppedId ||
            checks >= checkDelays.length || page.hidden) return
        refreshTimer = setTimeout(() => {
            if (!dialog.open || page.hidden || stream) return
            checks++
            refreshDevices()
        }, checkDelays[checks])
    }

    function render(video) {
        // A refresh while watching can report our own reservation as busy.
        if (stream && video?.vacuumId === stream.id && ['ready', 'busy'].includes(video.status)) return
        target = video && /^vacuum\.[a-z0-9_]+$/.test(video.vacuumId) && Object.hasOwn(hints, video.status)
            ? video : null
        stop()
        if (target?.vacuumId === stoppedId && target.status === 'ready') stoppedId = null
        recheckBusy()
        section.hidden = !target
        // A loopback link to Home Assistant only works on the host computer.
        setup.hidden = target?.status !== 'setup' || page.location?.hostname !== '127.0.0.1'
        if (target) show(target.status === 'ready' ? '查看实时画面' : '', hints[target.status])
    }

    async function play() {
        if (!dialog.open || page.hidden || target?.status !== 'ready') return
        const context = canvas.getContext('2d')
        if (!context || typeof createImageBitmap !== 'function') {
            show('', '当前浏览器不支持实时画面，请更新浏览器。')
            return
        }
        beforePlay()
        const feed = { id: target.vacuumId, controller: new AbortController() }
        stream = feed
        show('取消', '正在连接机器人摄像头…')
        feed.wait = setTimeout(() => stop('连接超时，请稍后重试。'), 90_000)
        feed.limit = setTimeout(() => stop('已达 5 分钟，本次查看已结束。'), 300_000)
        try {
            const stamp = sessionStamp?.()
            const response = await fetch('/api/robot-video/' + feed.id, {
                method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
                headers: stamp ? { 'X-Dashboard-Session': stamp } : undefined,
                signal: feed.controller.signal,
            })
            if (stream !== feed) return
            if (response.status !== 200) {
                const data = await response.json()
                if (stream === feed) stop(typeof data?.error === 'string' ? data.error : '无法连接机器人摄像头。')
                return
            }
            if (response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream') {
                throw new Error('Invalid robot video response')
            }
            for await (const jpeg of jpegFrames(response.body)) {
                if (stream !== feed) return
                const frame = await createImageBitmap(jpeg)
                try {
                    if (stream !== feed) return
                    if (canvas.width !== frame.width || canvas.height !== frame.height) {
                        canvas.width = frame.width
                        canvas.height = frame.height
                    }
                    context.drawImage(frame, 0, 0)
                    if (live.hidden) show('停止查看', '')
                    clearTimeout(feed.wait)
                    feed.wait = setTimeout(() => stop('画面更新超时，请重新连接。'), 20_000)
                } finally {
                    frame.close()
                }
            }
            if (stream === feed) stop('实时画面已结束。')
        } catch {
            if (stream === feed) stop('暂时无法播放，请检查机器人连接后重试。')
        }
    }

    toggle.addEventListener('click', () => {
        if (stream) stop()
        else void play()
    })
    dialog.addEventListener('close', () => render(null))
    page.addEventListener('visibilitychange', () => {
        if (page.hidden) stop()
        else recheckBusy()
    })
    page.defaultView.addEventListener('hashchange', () => {
        if (page.location?.hash !== '#agent' || !target || !dialog.open) return
        stop()
        dialog.close()
    })
    page.defaultView.addEventListener('pagehide', () => stop())
    return { render, stop, get active() { return Boolean(stream) } }
}
