const options = [['eco', '节能'], ['smart', '智能'], ['resident', '常驻']]

function node(tag, text) {
    const item = document.createElement(tag)
    item.textContent = text
    return item
}

export function createCameraSettings({ root, jsonRequest, sessionStamp }) {
    let active
    function clear() {
        active?.abort()
        active = null
        root.replaceChildren()
    }

    async function load(change) {
        const stamp = sessionStamp()
        clear()
        if (!stamp) return
        const job = active = new AbortController()
        const status = node('p', change ? '正在保存…' : '正在检查支持「流畅」播放的视频源…')
        status.setAttribute('role', 'status')
        root.append(node('h3', '摄像头解码'), status)
        let data
        try {
            data = await jsonRequest('/api/camera-settings', {
                signal: job.signal,
                ...(change && {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionStamp: stamp, ...change }),
                }),
            })
        } catch (error) {
            if (active === job && stamp === sessionStamp()) {
                status.textContent = error.message || '暂时无法读取视频策略。'
                const retry = node('button', '重新读取')
                retry.type = 'button'
                retry.addEventListener('click', () => void load())
                root.append(retry)
            }
            return
        }
        if (active !== job || stamp !== sessionStamp()) return
        if (!data.cameras.length) {
            status.textContent = '未发现已启用「流畅」播放的 ONVIF 视频源。'
            return
        }
        const count = data.cameras.filter(camera => camera.decoding).length
        status.textContent = (change ? '设置已保存。' : '') + '正在解码 ' + count + ' 路，空闲最多保留 ' + data.limit + ' 路。'
        root.append(node('p', '「流畅」播放会合并同一画面的选项。这里可分别设置每个视频源。节能在无人观看时立即释放。' + (data.idleSeconds
            ? '智能在家庭播放结束后保留 ' + data.idleSeconds + ' 秒。'
            : '智能已关闭，可在主机配置 HOUSEHOLD_CAMERA_IDLE_SECONDS 为 1 至 60 秒。') +
            '常驻即使无人观看也持续使用摄像头、主机和局域网带宽。以上设置仅影响本地解码，不会自动发送画面给模型。'))
        for (const camera of data.cameras) {
            const row = document.createElement('div')
            const label = node('label', camera.label + ' · ' + (camera.decoding ? '解码中' : '未解码') +
                ' · ' + camera.viewers + ' 路订阅' + (camera.degraded ? ' · 已降为节能' : ''))
            const select = document.createElement('select')
            for (const [mode, name] of options) {
                const option = node('option', name)
                option.value = mode
                option.selected = mode === camera.mode
                option.disabled = mode === 'smart' && !data.idleSeconds
                select.append(option)
            }
            label.append(select)
            const save = node('button', '应用')
            save.type = 'button'
            save.addEventListener('click', () => {
                if (active === job && stamp === sessionStamp()) void load({ entityId: camera.entityId, mode: select.value })
            })
            row.append(label, save)
            root.append(row)
        }
    }

    return { clear, load: () => load() }
}
