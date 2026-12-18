export const activityModes = Object.freeze(['off', 'manual', 'ask-auto'])

export function validActivityMinutes(value) {
    return /^[1-9]\d?$/.test(value) && Number(value) <= 60
}

// Permission to offer the switch is separate from an active, per-login watch.
export function activitySettings(env = process.env) {
    const raw = env.HOUSEHOLD_CHILD_ACTIVITY_MODE
    const mode = raw === undefined ? 'ask-auto' : String(raw).trim()
    const interval = String(env.HOUSEHOLD_CHILD_ACTIVITY_MINUTES ?? '').trim()
    return {
        mode: activityModes.includes(mode) ? mode : 'off',
        minutes: validActivityMinutes(interval) ? Number(interval) : 5,
    }
}
