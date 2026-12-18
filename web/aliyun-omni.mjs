const model = 'qwen3.8-omni-flash-realtime'
// Leave headroom below the provider's 256 KiB limit after Base64 encoding.
export const maxImageBytes = 190 * 1024

export function omniConnection(env) {
    return realtimeConnection(env, model)
}

export function realtimeConnection(env, model) {
    const key = env.DASHSCOPE_API_KEY?.trim()
    const workspace = env.DASHSCOPE_WORKSPACE_ID?.trim() ?? ''
    const region = env.DASHSCOPE_REGION?.trim() || 'cn-beijing'
    const configured = Boolean(key) && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(workspace)
        && ['cn-beijing', 'ap-southeast-1'].includes(region)
    const url = `wss://${workspace}.${region}.maas.aliyuncs.com/api-ws/v1/realtime?model=${model}`
    return { configured, key, url, model }
}

export function openOmniSocket(connect, { key, url }) {
    return connect(url, {
        headers: { Authorization: `Bearer ${key}` }, handshakeTimeout: 12000, maxPayload: 2 * 1024 * 1024,
        perMessageDeflate: false, followRedirects: false,
    })
}
