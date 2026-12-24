const endpoint = '/api/transfers'
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const time = new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
})

function bytes(size) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let index = 0
    while (size >= 1024 && index < units.length - 1) {
        size /= 1024
        index++
    }
    return Number(size.toFixed(2)) + ' ' + units[index]
}

// Send the original bytes, including empty files. XHR reports upload progress
// without reading a potentially large file into JS memory.
function uploadFile(file, stamp, signal, progress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', endpoint)
        xhr.setRequestHeader('X-Dashboard-Session', stamp)
        xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name))
        xhr.setRequestHeader('Content-Type', 'application/octet-stream')
        xhr.responseType = 'json'
        xhr.upload.onprogress = event => {
            if (event.lengthComputable && event.total) progress(Math.floor(100 * event.loaded / event.total))
        }
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) return resolve(xhr.response)
            reject(Object.assign(new Error(xhr.response?.error || '上传失败，请重试。'), { status: xhr.status }))
        }
        xhr.onerror = () => reject(new Error('连接中断，请刷新核对结果。'))
        xhr.onabort = () => reject(signal.reason)
        const cancel = () => xhr.abort()
        signal.addEventListener('abort', cancel, { once: true })
        xhr.onloadend = () => signal.removeEventListener('abort', cancel)
        xhr.send(file)
    })
}

export function createTransfers({ byId, element, lineIcon, jsonRequest, sessionStamp, androidShell, onExpired }) {
    const get = name => byId('transfer-' + name)
    const input = get('input')
    const drop = get('drop')
    const dialog = get('dialog')
    const list = get('list')
    const feedback = get('feedback')
    const progress = get('progress')
    const refresh = get('refresh')
    const pick = get('pick')
    let data
    let pending
    let writing
    let revision = 0
    let refreshNeeded = false

    function error(message = '') {
        get('error').hidden = !message
        get('error').textContent = message
    }

    function closeDialog() {
        pending = null
        if (dialog.open) dialog.close()
        get('confirm-name').textContent = ''
    }

    function row(file) {
        const item = element('li')
        item.dataset.fileId = file.id
        const info = element('div', 'transfer-info')
        const name = element('strong', null, file.name)
        name.dir = 'auto'
        info.append(name, element('span', null, bytes(file.size) + ' · ' + time.format(new Date(file.createdAt)) + ' 上传'))
        const expiry = element('time', null, time.format(new Date(file.expiresAt)) + ' 到期')
        expiry.dateTime = file.expiresAt
        const actions = element('div', 'transfer-actions')
        const link = element('a', 'button button-secondary')
        if (androidShell) {
            link.href = 'household://transfer/' + file.id + '?name=' + encodeURIComponent(file.name)
        } else {
            link.href = endpoint + '/' + file.id
            link.download = file.name
        }
        link.setAttribute('aria-label', '下载 ' + file.name)
        link.append(lineIcon('M12 3v13m-5-5 5 5 5-5M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4'), '下载')
        const remove = element('button', 'button', '删除')
        remove.type = 'button'
        remove.setAttribute('aria-label', '删除 ' + file.name)
        remove.setAttribute('aria-haspopup', 'dialog')
        remove.addEventListener('click', () => {
            if (writing || !data || data.sessionStamp !== sessionStamp()) return
            pending = file
            get('confirm-name').textContent = file.name
            dialog.showModal()
        })
        actions.append(link, remove)
        item.append(lineIcon('M5 2h9l5 5v15H5ZM14 2v6h5m-10 5h6m-6 4h4'), info, expiry, actions)
        return item
    }

    function render(next) {
        if (next) {
            if (!Array.isArray(next.files) || !next.files.every(file => idPattern.test(file.id))) {
                throw new Error('无法识别文件清单，请刷新重试。')
            }
            const hours = next.retentionHours
            const duration = hours % 24 ? hours + ' 小时' : hours / 24 + ' 天'
            const limit = bytes(next.maxFileBytes).replace(' ', '\u00a0')
            get('limits').textContent = '可多选，单个最大 ' + limit + '，' + duration + '后自动删除。'
            get('usage').textContent = '已用 ' + bytes(next.usedBytes) + ' / ' + bytes(next.quotaBytes)
            get('meter').max = next.quotaBytes
            get('meter').value = next.usedBytes
            get('count').textContent = next.files.length + ' / ' + next.maxFiles
        } else {
            get('usage').textContent = get('count').textContent = get('limits').textContent = ''
            get('meter').value = 0
        }
        // Published files are immutable. Keep existing rows in place so that an
        // incoming file from another device won't steal focus or a pending click.
        const files = next?.files || []
        const ids = new Set(files.map(file => file.id))
        const rows = new Map([...list.children].map(item => [item.dataset.fileId, item]))
        for (const [id, item] of rows) if (!ids.has(id)) list.removeChild(item)
        files.forEach((file, index) => {
            const item = list.children[index]
            if (item?.dataset.fileId !== file.id) list.insertBefore(rows.get(file.id) || row(file), item || null)
        })
        data = next
        get('storage').hidden = !data
        pick.disabled = !data || Boolean(writing)
        get('empty').hidden = !data || Boolean(data.files.length)
    }

    function reset() {
        revision++
        writing?.abort()
        writing = null
        refreshNeeded = false
        closeDialog()
        input.value = get('current').textContent = feedback.textContent = ''
        get('content').hidden = progress.hidden = true
        drop.classList.remove('dragging')
        list.inert = refresh.disabled = false
        error()
        render(null)
    }

    function denied(failure) {
        if (![401, 403, 423].includes(failure.status)) return false
        reset()
        if (failure.status !== 401) {
            get('unavailable').hidden = false
            get('unavailable').textContent = failure.message
        } else onExpired()
        return true
    }

    function verify(result, stamp) {
        if (!result?.sessionStamp) throw new Error('无法核对中转站状态，请刷新重试。')
        if (result.sessionStamp !== stamp) {
            throw Object.assign(new Error('管家账号已变化，请重新登录。'), { status: 401 })
        }
    }

    async function load() {
        const stamp = sessionStamp()
        if (!stamp || writing) return
        if (dialog.open || refresh.disabled) {
            refreshNeeded = true
            return
        }
        refreshNeeded = false
        const request = ++revision
        get('content').hidden = false
        refresh.disabled = true
        if (!data) feedback.textContent = '正在读取文件清单…'
        try {
            const result = await jsonRequest(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(15000) })
            if (request !== revision || stamp !== sessionStamp()) return
            verify(result, stamp)
            if (dialog.open) {
                refreshNeeded = true
                return
            }
            get('unavailable').hidden = true
            if (!data) {
                feedback.textContent = ''
                error()
            }
            render(result)
        } catch (failure) {
            if (request !== revision || stamp !== sessionStamp() || denied(failure)) return
            render(null)
            feedback.textContent = ''
            error(failure.message)
        } finally {
            if (request === revision) {
                refresh.disabled = false
                if (refreshNeeded && !dialog.open) void load()
            }
        }
    }

    // Mutations are serial. Invalidate any older list request before starting,
    // then re-read the server state, including after partial failure or cancel.
    async function change(files, remove) {
        const stamp = sessionStamp()
        if (!stamp || data?.sessionStamp !== stamp || writing || (!files.length && !remove)) return
        const request = ++revision
        writing = new AbortController()
        const { signal } = writing
        pick.disabled = refresh.disabled = list.inert = true
        error()
        feedback.textContent = ''
        try {
            if (remove) {
                const result = await jsonRequest(endpoint + '/' + remove.id + '/delete', {
                    method: 'POST', signal: AbortSignal.timeout(15000),
                })
                if (request !== revision || stamp !== sessionStamp()) return
                verify(result, stamp)
                if (!result.deleted) throw new Error('未能确认删除结果，请刷新文件清单。')
                feedback.textContent = '文件已从中转站删除。'
                return
            }
            progress.hidden = false
            let completed = 0
            let remaining = data.quotaBytes - data.usedBytes
            const failures = []
            for (const [index, file] of files.entries()) {
                if (signal.aborted) break
                const showProgress = percent => {
                    if (signal.aborted) return
                    get('current').textContent = (index + 1) + ' / ' + files.length + ' · ' + percent + '% · ' + file.name
                    get('bar').value = percent
                }
                showProgress(0)
                try {
                    if (file.size > data.maxFileBytes) throw new Error('超过单个文件大小上限。')
                    if (file.size > remaining) throw new Error('中转站剩余空间不足。')
                    if (data.files.length + completed >= data.maxFiles) throw new Error('中转站文件数已达上限。')
                    const result = await uploadFile(file, stamp, signal, showProgress)
                    if (request !== revision || stamp !== sessionStamp()) return
                    verify(result, stamp)
                    if (!result.file?.id) throw new Error('未能确认上传结果。')
                    completed++
                    remaining -= file.size
                } catch (failure) {
                    if (request !== revision || stamp !== sessionStamp()) return
                    if (signal.aborted) break
                    if (denied(failure)) return
                    failures.push(file.name + ' · ' + failure.message)
                }
            }
            feedback.textContent = (signal.aborted ? '已停止上传。' : '') + '已上传 ' + completed + ' / ' + files.length + ' 个文件。'
            error(failures.join('\n'))
        } catch (failure) {
            if (request === revision && stamp === sessionStamp() && !denied(failure)) error(failure.message)
        } finally {
            if (request === revision) {
                writing = null
                progress.hidden = true
                get('current').textContent = ''
                refresh.disabled = list.inert = false
                await load()
            }
        }
    }

    refresh.addEventListener('click', () => {
        error()
        feedback.textContent = ''
        void load()
    })
    dialog.addEventListener('close', () => {
        if (dialog.open) return
        closeDialog()
        if (refreshNeeded) void load()
    })
    get('cancel').addEventListener('click', closeDialog)
    get('delete').addEventListener('click', () => {
        const file = pending
        closeDialog()
        void change([], file)
    })
    get('stop').addEventListener('click', () => writing?.abort())
    pick.addEventListener('click', () => input.click())
    input.addEventListener('change', () => {
        const files = [...input.files]
        input.value = ''
        void change(files)
    })
    drop.addEventListener('dragover', event => {
        event.preventDefault()
        if (!pick.disabled) drop.classList.add('dragging')
    })
    drop.addEventListener('dragleave', () => drop.classList.remove('dragging'))
    drop.addEventListener('drop', event => {
        event.preventDefault()
        drop.classList.remove('dragging')
        if (!pick.disabled) void change([...event.dataTransfer.files])
    })
    return { load, reset, closeDialog }
}
