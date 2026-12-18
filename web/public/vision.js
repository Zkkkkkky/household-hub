function sharingHint(call) {
    if (call.state === 'stopping') return '正在停止共享…'
    if (call.state === 'starting') return '正在连接摄像头，请等画面就绪后再说话。'
    if (call.state === 'active') return '画面已就绪。每说完一句发一帧，只回答画面问题，不控制设备。发图后本次通话不再自动提取记忆。'
    if (call.muted) return '取消静音后可重新共享。'
    return (call.message || '') + '看一次直接说。持续共享最长 5 分钟，每说完一句发一帧给百炼，只回答画面问题。'
}

export function createVision({ byId, isAvailable, cameraProfileLabel, onChange }) {
    const bar = byId('vision-bar')
    const source = byId('vision-source')
    const share = byId('vision-share')
    const hint = byId('vision-hint')
    let sessionStamp
    let omni
    let devices
    let selectedId

    function updateSources(next) {
        if (next === devices) return
        devices = next
        const cameras = []
        for (const device of devices ?? []) {
            for (const entity of device.entities) {
                if (entity.visionCamera !== true || entity.domain !== 'camera' ||
                    !isAvailable(entity) || entity.state === 'off') continue
                const profile = cameraProfileLabel(entity)
                const name = profile.startsWith(device.name) ? '' : device.name
                const room = entity.room || device.room
                const label = [room !== '未分配房间' && room, name, profile].filter(Boolean).join(' · ')
                cameras.push({ id: entity.id, label, device })
            }
        }
        const options = cameras.map(({ id, label }) => new Option(label, id))
        // Only preselect on first load and when all profiles belong to one device.
        if (selectedId === undefined && cameras.length) {
            selectedId = cameras.every(camera => camera.device === cameras[0].device) ? cameras[0].id : ''
        }
        if (cameras.length && !cameras.some(camera => camera.id === selectedId)) {
            options.unshift(new Option('选择摄像头', ''))
        }
        source.replaceChildren(...options)
        if (selectedId && options.some(option => option.value === selectedId)) source.value = selectedId
    }

    function render(options) {
        if (sessionStamp !== options.sessionStamp) {
            cancel()
            selectedId = undefined
            devices = undefined
        }
        sessionStamp = options.sessionStamp
        omni = options.omni
        const call = omni?.vision
        updateSources(sessionStamp && call ? options.devices ?? null : null)
        const sharing = Boolean(call?.entityId)
        bar.hidden = !source.options.length
        share.hidden = bar.hidden
        share.disabled = bar.hidden || !call?.ready || call.muted || !source.value || call.state === 'stopping'
        source.disabled = sharing
        source.title = source.selectedOptions[0]?.textContent || ''
        share.setAttribute('aria-pressed', String(sharing))
        share.textContent = sharing ? '停止共享' : '持续共享'
        const text = bar.hidden ? '' : sharingHint(call)
        if (hint.textContent !== text) hint.textContent = text
        if (sharing && call.entityId !== source.value) cancel()
    }

    function cancel() {
        const call = omni?.vision
        if (call?.entityId && call.state !== 'stopping') omni.shareCamera(null)
    }

    source.addEventListener('change', () => {
        selectedId = source.value
        onChange()
    })
    share.addEventListener('click', () => {
        if (!share.disabled) omni.shareCamera(omni.vision.entityId ? null : source.value)
    })
    return { render, cancel }
}
