import { haOrigin, readDeviceDiagnostics, readDevices } from './home-assistant.mjs'

const anomalousStates = new Set(['unavailable', 'unknown'])
const monitoredDomains = new Set(['humidifier', 'vacuum', 'camera', 'climate', 'sensor'])

export function detectBuiltInAnomaly(eventData) {
    const entityId = eventData?.entity_id
    if (typeof entityId !== 'string' || !entityId.includes('.')) return null
    const domain = entityId.split('.')[0]
    if (!monitoredDomains.has(domain)) return null

    const oldState = eventData?.old_state?.state
    const newStateObj = eventData?.new_state
    const newState = newStateObj?.state
    if (!newState || oldState === newState) return null

    const friendly = newStateObj?.attributes?.friendly_name || entityId

    if (anomalousStates.has(newState) && oldState && !anomalousStates.has(oldState)) {
        return {
            alertKey: `state:${entityId}:${newState}`,
            severity: domain === 'camera' || domain === 'vacuum' ? 'warning' : 'info',
            title: `${friendly}状态变为${newState === 'unavailable' ? '不可用' : '未知'}`,
            summary: `实体 ${entityId} 从 ${oldState} 变为 ${newState}。`,
            entityId,
            evidence: { entityId, domain, from: oldState, to: newState },
        }
    }

    if (domain === 'sensor' && entityId.includes('filter_life')) {
        const numeric = Number(newState)
        const prevNumeric = Number(oldState)
        if (Number.isFinite(numeric) && numeric >= 0 && numeric <= 10 && (!Number.isFinite(prevNumeric) || prevNumeric > 10)) {
            return {
                alertKey: `filter:${entityId}`,
                severity: 'warning',
                title: `${friendly}滤芯剩余寿命偏低（${numeric}%）`,
                summary: `实体 ${entityId} 当前滤芯寿命为 ${numeric}%，建议及时准备更换滤芯。`,
                entityId,
                evidence: { entityId, domain, filterLifePercent: numeric },
                cooldownMs: 24 * 60 * 60 * 1000,
            }
        }
    }

    return null
}

export function createHomeAssistantDaemon({
    token = process.env.HOUSEHOLD_HA_DAEMON_TOKEN?.trim() || '',
    memoryStore,
    butler,
    onAlert,
    onStateChange,
    onPatrolTick,
    cooldownMs = 30 * 60 * 1000,
    patrolIntervalMs = 15 * 60 * 1000,
    initialReconnectMs = 2000,
    maxReconnectMs = 60_000,
} = {}) {
    let running = false
    let socket = null
    let reconnectTimer = null
    let patrolTimer = null
    let reconnectDelay = initialReconnectMs
    let state = token ? 'idle' : 'disabled'
    let lastConnectedAt = null
    let lastEventAt = null
    let cachedSnapshot = null
    const recentAlerts = new Map()
    const seenVendorErrors = new Set()

    function inCooldown(alertKey, customCooldownMs = cooldownMs, now = Date.now()) {
        const previous = recentAlerts.get(alertKey)
        if (previous && now - previous < customCooldownMs) return true
        recentAlerts.set(alertKey, now)
        if (recentAlerts.size > 500) {
            for (const [key, ts] of recentAlerts) {
                if (now - ts >= Math.max(cooldownMs, 24 * 60 * 60 * 1000)) recentAlerts.delete(key)
            }
        }
        return false
    }

    async function getSnapshot({ signal } = {}) {
        if (!token) throw new Error('后台只读令牌未配置')
        cachedSnapshot = await readDevices(token, { includeDiagnostics: true, signal })
        return cachedSnapshot
    }

    async function getDiagnostics(device, { signal } = {}) {
        if (!token) return { homeAssistantLog: { status: 'unavailable', entries: [] }, vendorErrors: [] }
        return readDeviceDiagnostics(token, device, { signal })
    }

    async function emitAlert({ source = 'ha-daemon', alertKey, severity = 'info', title, summary, evidence = null, cooldownMs: customCooldown, runDiagnosis = false }) {
        const key = alertKey || `${source}:${title}`
        if (inCooldown(key, customCooldown)) return null

        let finalSummary = summary
        let finalEvidence = evidence ? { ...evidence } : {}

        if (runDiagnosis && butler && token) {
            const diagnosis = await butler.runBackgroundDiagnosis({
                title,
                contextText: JSON.stringify({ summary, evidence }).slice(0, 1500),
                getDevices: getSnapshot,
                getDiagnostics,
            })
            if (diagnosis?.status === 'ok' && diagnosis.summary) {
                finalSummary = `${summary}\n${diagnosis.summary}`
                finalEvidence.diagnosisTools = diagnosis.tools
            } else if (diagnosis?.skipped) {
                finalEvidence.diagnosisSkipped = diagnosis.skipped
            }
        }

        const record = memoryStore
            ? memoryStore.recordPatrolEvent({ source, severity, title, summary: finalSummary, evidence: finalEvidence })
            : {
                id: Date.now(),
                source,
                severity,
                title,
                summary: finalSummary,
                evidence: finalEvidence,
                acknowledged: false,
                createdAt: new Date().toISOString(),
            }
        onAlert?.(record)
        return record
    }

    async function handleStateChanged(eventData) {
        lastEventAt = new Date().toISOString()
        const builtIn = detectBuiltInAnomaly(eventData)
        if (builtIn) {
            await emitAlert({
                source: 'ha-daemon',
                alertKey: builtIn.alertKey,
                severity: builtIn.severity,
                title: builtIn.title,
                summary: builtIn.summary,
                evidence: builtIn.evidence,
                cooldownMs: builtIn.cooldownMs,
                runDiagnosis: true,
            })
        }
        if (typeof onStateChange === 'function') {
            await onStateChange(eventData, {
                cachedSnapshot,
                getDevices: getSnapshot,
                getDiagnostics,
                emitAlert: (alert) => emitAlert({ ...alert, runDiagnosis: false }),
            })
        }
    }

    async function runPatrolCycle() {
        if (!running || !token) return
        let snapshot
        try {
            snapshot = await getSnapshot()
        } catch {
            return
        }
        for (const device of snapshot.devices) {
            for (const vendorError of device.diagnostics?.vendorErrors ?? []) {
                const key = `${device.id}:${vendorError.operation}:${vendorError.code}`
                if (seenVendorErrors.has(key)) continue
                seenVendorErrors.add(key)
                await emitAlert({
                    source: 'ha-daemon',
                    alertKey: `vendor:${key}`,
                    severity: 'warning',
                    title: `${device.name}厂商接口返回错误码`,
                    summary: `${device.room}的${device.name}在 ${vendorError.operation} 请求中返回错误码 ${vendorError.code ?? '未知'}。`,
                    evidence: { deviceId: device.id, room: device.room, operation: vendorError.operation, code: vendorError.code },
                    runDiagnosis: true,
                })
            }
        }
        if (typeof onPatrolTick === 'function') {
            await onPatrolTick(snapshot, {
                getDevices: async () => snapshot,
                getDiagnostics,
                emitAlert: (alert) => emitAlert({ ...alert, runDiagnosis: false }),
            })
        }
    }

    function scheduleReconnect() {
        if (!running || state === 'auth_invalid' || reconnectTimer) return
        const delay = reconnectDelay
        reconnectDelay = Math.min(maxReconnectMs, reconnectDelay * 2)
        state = 'reconnecting'
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null
            connect()
        }, delay)
        reconnectTimer.unref()
    }

    function connect() {
        if (!running || !token) return
        state = 'connecting'
        const socketUrl = new URL('/api/websocket', haOrigin)
        socketUrl.protocol = 'ws:'
        const ws = new WebSocket(socketUrl)
        socket = ws

        ws.addEventListener('message', ({ data }) => {
            if (socket !== ws) return
            let message
            try {
                message = JSON.parse(data)
            } catch {
                return
            }
            if (message.type === 'auth_required') {
                ws.send(JSON.stringify({ type: 'auth', access_token: token }))
            } else if (message.type === 'auth_invalid') {
                state = 'auth_invalid'
                ws.close()
            } else if (message.type === 'auth_ok') {
                state = 'connected'
                reconnectDelay = initialReconnectMs
                lastConnectedAt = new Date().toISOString()
                ws.send(JSON.stringify({ id: 1, type: 'subscribe_events', event_type: 'state_changed' }))
                void runPatrolCycle()
            } else if (message.type === 'event' && message.event?.event_type === 'state_changed') {
                void handleStateChanged(message.event.data)
            }
        })

        const handleClose = () => {
            if (socket !== ws) return
            socket = null
            if (running && state !== 'auth_invalid') scheduleReconnect()
        }
        ws.addEventListener('error', handleClose)
        ws.addEventListener('close', handleClose)
    }

    function start() {
        if (!token || running) return
        running = true
        connect()
        if (patrolIntervalMs > 0) {
            patrolTimer = setInterval(() => {
                void runPatrolCycle()
            }, patrolIntervalMs)
            patrolTimer.unref()
        }
    }

    function stop() {
        running = false
        if (reconnectTimer) {
            clearTimeout(reconnectTimer)
            reconnectTimer = null
        }
        if (patrolTimer) {
            clearInterval(patrolTimer)
            patrolTimer = null
        }
        if (socket) {
            const active = socket
            socket = null
            active.close()
        }
        if (token) state = 'stopped'
    }

    return {
        start,
        stop,
        emitAlert,
        runPatrolCycle,
        getSnapshot,
        getDiagnostics,
        status() {
            return {
                configured: Boolean(token),
                state,
                lastConnectedAt,
                lastEventAt,
                cachedDevices: cachedSnapshot?.devices?.length ?? 0,
            }
        },
    }
}
