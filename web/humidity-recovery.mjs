const commandFailures = {
    401: 'reauthorize',
    403: 'permission_denied',
    408: 'cancelled',
    409: 'busy',
    504: 'outcome_unknown',
}

const logCategories = {
    timeout: '请求超时',
    authentication_error: '认证错误',
    connection_error: '连接错误',
    setup_error: '初始化错误',
    vendor_command_rejected: '厂商拒绝请求',
    integration_log: '集成警告或错误',
}

export function humidityFailure(error) {
    return {
        status: commandFailures[error?.status] ?? 'rejected',
        ...(Object.hasOwn(error ?? {}, 'observedHumidity') ? { observedHumidity: error.observedHumidity } : {}),
        ...(Number.isInteger(error?.homeAssistantStatus) ? { homeAssistantStatus: error.homeAssistantStatus } : {}),
    }
}

export async function diagnoseHumidityOutcome(outcome, device, getDiagnostics, { signal } = {}) {
    if (signal?.aborted || outcome.observedHumidity === outcome.targetHumidity ||
        !['submitted', 'rejected', 'outcome_unknown'].includes(outcome.status)) return outcome

    let diagnostics
    try {
        diagnostics = await getDiagnostics(device, { signal })
    } catch (error) {
        diagnostics = {
            homeAssistantLog: { status: [401, 403].includes(error?.status) ? 'permission_denied' : 'unavailable', entries: [] },
        }
    }
    return { ...outcome, diagnostics }
}

export function humidityRecoveryReport(outcome) {
    const httpStatus = outcome.homeAssistantStatus ? `（HTTP ${outcome.homeAssistantStatus}）` : ''
    const submission = {
        submitted: 'Home Assistant 已接受设置请求。',
        outcome_unknown: `设置请求是否执行尚未确认${httpStatus}。`,
        rejected: `Home Assistant 拒绝了设置请求${httpStatus}。`,
        permission_denied: `当前账号无权执行湿度设置${httpStatus}。`,
        reauthorize: 'Home Assistant 授权失效，需要重新连接。',
        busy: '这台设备有一条设置请求仍在处理中。',
        cancelled: '湿度设置已取消。',
    }[outcome.status]
    if (!submission) return []

    const report = [submission]
    if (Number.isFinite(outcome.observedHumidity)) {
        report.push(`Home Assistant 回读的目标湿度为 ${outcome.observedHumidity}%，本次请求值为 ${outcome.targetHumidity}%。`)
    } else if (outcome.observedHumidity === null) {
        report.push('尝试回读同一台设备，未取得有效的目标湿度。')
    }

    const log = outcome.diagnostics?.homeAssistantLog
    if (log?.status === 'ok') {
        const categories = [...new Set(log.entries.map((entry) => logCategories[entry.category] ?? '集成警告或错误'))]
        report.push(categories.length
            ? `Home Assistant 的相关集成近期记录了${categories.join('、')}，尚无法确认这些记录是否对应本次设置。`
            : '已查阅 Home Assistant 系统日志，未找到相关集成的近期警告或错误。')
    } else if (log?.status === 'permission_denied') {
        report.push('当前会话无权读取 Home Assistant 系统日志。')
    } else if (log?.status === 'unavailable') {
        report.push('尝试读取 Home Assistant 系统日志，暂未取得日志摘要。')
    }
    return report
}
