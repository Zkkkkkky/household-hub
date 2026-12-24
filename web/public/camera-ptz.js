// Chat requires the main model. Manual controls and reminder permissions are separate.
export function cameraChatAccess(session) {
    const agent = Boolean(session?.authenticated && session.agentConfigured)
    const read = agent && session.visionConfigured === true && ['read', 'ptz'].includes(session.agentCamera)
    const ptzNames = []
    if (agent && !session.remote && session.agentCamera === 'ptz') {
        if (session.tplinkCamera === true && session.tplinkPtz === true) ptzNames.push('TP-LINK 云台')
        if (session.kudoudingCamera === true && session.kudoudingPtz === true) ptzNames.push('酷豆丁云台')
    }
    const minutes = session?.visionMinutes
    return { read, ptz: ptzNames.length > 0, ptzNames, minutes: read && !session.remote && Number.isSafeInteger(minutes) && minutes > 0 ? minutes : 0 }
}

// Each click requests one bounded step. Never queue motions or retry a POST.
export function createCameraPtz({ byId, jsonRequest, camera = 'tplink' }) {
    const endpoint = '/api/direct/' + camera + '/ptz'
    const panel = byId(camera + '-ptz')
    panel.append(byId('camera-ptz-controls').content.cloneNode(true))
    const buttons = [...panel.querySelectorAll('button[data-ptz]')]
    const notice = panel.querySelector('.ptz-message')
    const retry = panel.querySelector('.ptz-retry')
    notice.id = camera + '-ptz-message'
    retry.id = camera + '-ptz-retry'
    let owner
    let request
    let ready = false

    function display(message, allowRetry = false) {
        notice.textContent = message
        retry.hidden = !allowRetry
        for (const button of buttons) {
            button.disabled = !ready || Boolean(request && (button.dataset.ptz !== 'stop' || request.action === 'stop'))
        }
    }

    async function run(action) {
        if (!owner || (request && (action !== 'stop' || request.action === 'stop'))) return
        const probe = action === 'status'
        if (!probe && !ready) return
        const current = { action, controller: new AbortController() }
        request?.controller.abort()
        request = current
        display(probe ? '正在检测…' : action === 'stop' ? '正在停止…' : '正在转动…')
        try {
            const result = await jsonRequest(endpoint, {
                cache: 'no-store', mode: 'same-origin', redirect: 'error',
                signal: AbortSignal.any([current.controller.signal, AbortSignal.timeout(20_000)]),
                headers: { 'X-Dashboard-Session': owner, ...(!probe && { 'Content-Type': 'application/json' }) },
                ...(!probe && { method: 'POST', body: JSON.stringify({ sessionStamp: owner, action }) }),
            })
            if (request !== current) return
            request = null
            if (probe) {
                ready = result?.supported === true && ['relative', 'continuous'].includes(result.method) &&
                    Array.isArray(result.axes) && result.axes.includes('pan') && result.axes.includes('tilt')
                if (!ready) return display('设备未报告可用的云台点动功能。', true)
            } else if (!result?.ok) return display('未确认指令，请查看画面。')
            display('点击一次转动一小步')
        } catch (error) {
            if (request !== current) return
            request = null
            if ([401, 403].includes(error.status)) ready = false
            display(error.status === 429 ? '请稍后再点。' : probe ? '暂时连不上云台。' :
                '未确认指令，请先查看画面。', !ready)
        }
    }
    for (const button of buttons) button.addEventListener('click', () => void run(button.dataset.ptz))
    retry.addEventListener('click', () => void run('status'))
    return function render(stamp) {
        if (owner === stamp) return
        request?.controller.abort()
        request = null
        owner = stamp
        ready = false
        panel.hidden = !owner
        if (owner) void run('status')
        else display('')
    }
}
