// The desktop editor and runtime must agree on permission defaults and budgets.
export function validTaskLimit(value) {
    return /^[1-9]\d?$/.test(value) && Number(value) <= 60
}

export function validTaskTimeout(value) {
    return /^[1-9]\d{1,2}$/.test(value) && Number(value) >= 15 && Number(value) <= 180
}

export function taskSearchRequested(env) {
    return String(env.HOUSEHOLD_TASK_WEB_SEARCH_ENABLED ?? '').trim() === '1'
}

export function taskSettings(env = process.env) {
    const limit = String(env.HOUSEHOLD_TASK_HOURLY_LIMIT ?? '').trim()
    const timeout = String(env.HOUSEHOLD_TASK_TIMEOUT_SECONDS ?? '').trim()
    const enabled = value => value === undefined || String(value).trim() === '1'
    return {
        agentEnabled: enabled(env.HOUSEHOLD_TASK_AGENT_ENABLED),
        pushEnabled: enabled(env.HOUSEHOLD_TASK_PUSH_ENABLED),
        hourlyLimit: validTaskLimit(limit) ? Number(limit) : 12,
        timeoutSeconds: validTaskTimeout(timeout) ? Number(timeout) : 90,
        webSearchEnabled: taskSearchRequested(env) && Boolean(env.HOUSEHOLD_TASK_SEARCH_KEY?.trim()),
    }
}
