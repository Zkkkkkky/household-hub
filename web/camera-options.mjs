export const cameraLayouts = Object.freeze(['tabs', 'all'])
export const agentCameraModes = Object.freeze(['off', 'read', 'ptz'])

function enabledByDefault(value) {
    return value === undefined || String(value).trim() === '1'
}

export function validVisionMinutes(value) {
    return /^(0|[1-9]\d?)$/.test(value) && Number(value) <= 30
}

export function cameraOptions(env = process.env) {
    const layout = String(env.HOUSEHOLD_CAMERA_LAYOUT ?? '').trim()
    // An old opt-out still applies until the user chooses a new tool permission.
    const permission = env.HOUSEHOLD_AGENT_CAMERA === undefined
        ? (enabledByDefault(env.HOUSEHOLD_HOME_PRESENCE) ? 'ptz' : 'off')
        : String(env.HOUSEHOLD_AGENT_CAMERA).trim()
    const raw = env.HOUSEHOLD_VISION_CONTEXT_MINUTES
    const minutes = raw === undefined ? '5' : String(raw).trim()
    return {
        layout: cameraLayouts.includes(layout) ? layout : 'tabs',
        tplinkAutoplay: enabledByDefault(env.HOUSEHOLD_TPLINK_AUTOPLAY),
        ptz: enabledByDefault(env.HOUSEHOLD_TPLINK_PTZ),
        kudoudingPtz: enabledByDefault(env.HOUSEHOLD_KUDOUDING_PTZ),
        agentCamera: agentCameraModes.includes(permission) ? permission : 'off',
        visionMinutes: validVisionMinutes(minutes) ? Number(minutes) : 0,
    }
}
