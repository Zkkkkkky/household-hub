import { classifyControlTargets, createHouseholdTools, presetFailureMessage, sanitizeControlParams } from './agent.mjs'

export const controlTools = new Set(['control_home_device', 'set_home_target_humidity', 'set_water_dispenser_preset', 'wake_ps5'])

// The speech transcript comes from a separate recognizer. Use it to corroborate
// the model's request, never to construct an arbitrary HA service call.
const on = /打开|开启|开机|启动|(?<!开)开(?!关|着|了)|turnon/u
const off = /关闭|关掉|关上|关机|关停|(?<!开)关(?!着|了)|turnoff/u
const adjust = /调到|调成|调为|调至|调节|调整|设置|设成|设为|设到|改为|改成|改到|升到|降到|切换到|切到|set/u
const actions = new Map([
    ['turn_on', on], ['turn_off', off], ['open_cover', /打开|拉开|开启|开/u],
    ['close_cover', /关闭|关上|关掉|闭合|合上|拉上|关/u], ['stop_cover', /停/u],
    ['start', /开始|启动|继续|恢复|去扫|扫一下|扫地吧|清扫一下|打扫一下/u],
    ['pause', /暂停|停一下/u], ['stop', /停止|结束|取消|停下/u],
    ['return_to_base', /回充|回去充电|回.*(?:基站|充电座|充电桩)|返回充电/u],
    ['locate', /定位|找一下|寻找|响一声/u],
    ['media_play', /播放|继续播/u], ['media_pause', /暂停/u], ['media_stop', /停止|结束/u],
])
const settings = new Map([
    ['set_temperature', 'temperature'], ['set_percentage', 'percentage'], ['set_cover_position', 'position'],
    ['set_hvac_mode', 'hvac_mode'], ['set_fan_mode', 'fan_mode'], ['set_mode', 'mode'],
    ['volume_set', 'volume_level'], ['volume_mute', 'is_volume_muted'],
])
const modes = new Map(Object.entries({
    cool: '制冷', heat: '制热', dry: '除湿', fan_only: '送风', heat_cool: '自动制冷制热', auto: '自动',
    low: '低速', medium: '中速', high: '高速', silent: '静音', sleep: '睡眠', eco: '节能', off: '关闭',
}))
const aliases = new Map([
    ['light', /灯|照明/u], ['climate', /空调/u], ['switch', /开关|插座/u], ['fan', /风扇|电扇/u],
    ['cover', /窗帘/u], ['humidifier', /除湿机|除湿器|抽湿机|加湿器|加湿机/u], ['water_heater', /热水器/u],
    ['vacuum', /扫地机|扫拖|机器人/u], ['media_player', /电视|音箱|播放器/u],
])

function normalize(text) {
    return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
}

function spokenNumber(word) {
    const digits = '零一二三四五六七八九'
    const chars = word.replaceAll('两', '二')
    if (!/[十百千]/u.test(chars)) return Array.from(chars, char => digits.indexOf(char)).join('')
    let result = 0
    let digit = 0
    for (const char of chars) {
        if (digits.includes(char)) digit = digits.indexOf(char)
        else {
            result += (digit || 1) * ({ 十: 10, 百: 100, 千: 1000 })[char]
            digit = 0
        }
    }
    return String(result + digit)
}

export function commandText(transcript) {
    const text = normalize(transcript)
        .replace(/^(?:你好[,。]?|管家[,。]?|小管家[,。]?)*/u, '')
        .replace(/^(?:能不能|可不可以|能否|可以)(?=帮我|把|将)/u, '')
        .replace(/(?:好吗|可以吗|行吗|吧|谢谢)[?。!]*$/u, '')
        .replace(/[。!]+$/u, '')
        // “把除湿机关了” is an imperative. Keep “我把除湿机关了” and “除湿机关了” descriptive.
        .replace(/^((?:请|麻烦|帮我|给我|现在|快)*(?:把|将).+?)(?:给)?(关掉|关闭|打开|开启|关|开)了$/u, '$1$2')
    if (!text || /[“”「」"'?]|不|别|无需|禁止|取消指令|算了|如果|假如|假设|比如|举例|怎么|如何|为什么|是否|有没有|什么时候|吗$|了$|已经|刚刚|我刚|提醒|定时|稍后|分钟后|小时后/u.test(text)) return ''
    return text.replace(/百分之([零一二两三四五六七八九十百]+|\d+(?:\.\d+)?)/gu,
        (_, n) => (/^\d/u.test(n) ? n : spokenNumber(n)) + '%')
        .replace(/[零一二两三四五六七八九十百千]+(?=摄氏度|度|毫升|%)/gu, spokenNumber)
}

// When the model shortens “落地灯” to “灯”, a unique match can still be the
// wrong light. Compare the spoken subject to the actual device before writing.
function matchesPowerTarget(text, args, target) {
    const subject = text.replace(actions.get(args.action), '')
        .replace(/^(?:请|麻烦|帮我|帮忙|给我|把|将|现在|一下|下|快|给|,)+/u, '')
        .replace(/(?:一下|下|谢谢|给|,)+$/u, '')
        .replace(/所有|全部|全屋|全家|都|一起|同时|里的|的/gu, '')
    const room = normalize(args.room || target.room || '')
    const name = subject.startsWith(room) ? subject.slice(room.length) : subject
    if (!name) return false
    const candidates = [target.deviceName, target.entityName, args.device].filter(Boolean).map(normalize)
    if (candidates.some(candidate => candidate.includes(name))) return true
    const alias = aliases.get(target.domain)
    return alias && name.match(alias)?.[0] === name
}

function matchesSetting(key, value, text) {
    if (key === 'is_volume_muted') {
        const unmute = /取消静音|解除静音|恢复声音/u.test(text)
        return value === false ? unmute : value === true && !unmute && text.includes('静音')
    }
    if (typeof value === 'string') return Boolean(value) && (text.includes(normalize(value)) || (modes.has(value) && text.includes(modes.get(value))))
    if (typeof value !== 'number') return false
    const requested = key === 'volume_level' ? Math.round(value * 100) : value
    // Only compare numbers following the last adjustment verb, e.g. “从 23 调到 26”.
    const values = text.split(adjust).at(-1).match(/-?\d+(?:\.\d+)?/gu)
    return values?.some(n => Number(n) === requested)
}

function validateCommand(snapshot, args, text) {
    const { action, device, room, domain, params = {}, batch = false } = args
    if (args.entityId !== undefined || typeof action !== 'string' || typeof batch !== 'boolean' ||
        (domain !== undefined && typeof domain !== 'string') || !params || typeof params !== 'object' || Array.isArray(params)) {
        return 'invalid_params'
    }
    if (batch && !/所有|全部|全屋|全家|都|一起|同时/u.test(text)) return 'not_requested'
    if (room && !text.includes(normalize(room))) return 'target_mismatch'
    const keyword = normalize(device ?? '').replaceAll('的', '')
    if (keyword ? !text.replaceAll('的', '').includes(keyword) : !aliases.get(domain)?.test(text)) return 'target_mismatch'
    const setting = settings.get(action)
    const keys = Object.keys(params)
    if (setting && !Object.hasOwn(params, setting)) return 'invalid_params'
    if (keys.length) {
        if (setting !== 'is_volume_muted' && !adjust.test(text) && !on.test(text) && !off.test(text)) return 'not_requested'
        if (!keys.every(key => matchesSetting(key, params[key], text))) return 'not_requested'
    } else if (!actions.get(action)?.test(text)) return 'not_requested'
    if ((action === 'turn_on' && off.test(text)) || (action === 'turn_off' && on.test(text))) return 'not_requested'

    const check = classifyControlTargets(snapshot, args, text)
    if (check.status !== 'ready') return // Let the shared tool return candidates or the exact refusal.
    const rooms = new Set(snapshot.devices.flatMap(d => [d.room, ...d.entities.map(e => e.room)]).filter(Boolean).map(normalize))
    const spokenRooms = [...rooms].filter(name => text.includes(name))
    for (const target of check.targets) {
        if (spokenRooms.length && !spokenRooms.includes(normalize(target.room ?? ''))) return 'target_mismatch'
        if (!keys.length && ['turn_on', 'turn_off', 'open_cover', 'close_cover'].includes(action) &&
            !matchesPowerTarget(text, args, target)) return 'target_mismatch'
        if (target.domain === 'humidifier' && ((text.includes('除湿机') && target.attributes.device_class === 'humidifier') ||
            (text.includes('加湿') && target.attributes.device_class === 'dehumidifier'))) return 'target_mismatch'
        if (target.state === 'unavailable') return 'unavailable'
        try {
            const clean = sanitizeControlParams(target.domain, action, params)
            if (keys.some(key => !Object.hasOwn(clean, key) || clean[key] !== params[key])) return 'invalid_params'
        } catch {
            return 'invalid_params'
        }
    }
}

export async function executeVoiceControl({ call, args, transcript, getDevices, controls, signal }) {
    if (!controls) return { status: 'unsupported' }
    const text = commandText(transcript)
    if (!text) return { status: 'not_requested' }
    let snapshot
    try {
        snapshot = await getDevices({ signal, philipsOnly: call.name === 'set_water_dispenser_preset' })
    } catch {
        return { status: 'unavailable' }
    }
    signal.throwIfAborted()
    if (call.name === 'control_home_device') {
        // Resolve an appliance power request even if the model supplied the generic
        // "switch" domain or only the domain and a room. Keep explicit sub-controls separate.
        if (['turn_on', 'turn_off'].includes(args.action) &&
            [undefined, '', 'switch', 'humidifier', 'dehumidifier'].includes(args.domain)) {
            const appliance = text.match(aliases.get('humidifier'))?.[0]
            if (appliance && (!args.device || normalize(args.device) === appliance)) {
                args = { ...args, device: appliance, domain: 'humidifier' }
            }
        }
        const status = validateCommand(snapshot, args, text)
        if (status) return { status }
    }
    let special
    const protectedDevice = () => Object.assign(new Error('此设备只供查看。'), { status: 403 })
    const runtime = {
        state: {}, recordTool() {}, currentMessage: () => text,
        getDevices: async () => snapshot,
        recordAudit: controls.recordAudit,
        callService(request, options) {
            signal.throwIfAborted()
            return controls.callService(request, options)
        },
        createPendingAction(input) {
            signal.throwIfAborted()
            return controls.createPendingAction(input)
        },
        setHumidity(id, humidity, options) {
            signal.throwIfAborted()
            if (snapshot.devices.some(item => item.controlBlocked && item.entities.some(entity => entity.id === id))) throw protectedDevice()
            special = { entityId: id, domain: 'humidifier', service: 'set_humidity', params: { humidity } }
            return controls.setHumidity(id, humidity, options)
        },
        setWaterDispenserPreset(device, preset, options) {
            signal.throwIfAborted()
            if (device.controlBlocked) throw protectedDevice()
            special = { entityId: device.id, domain: 'household_philips_water', service: 'set_preset', params: preset }
            return controls.setWaterDispenserPreset(device, preset, options)
        },
    }
    const tool = createHouseholdTools(runtime).find(item => item.name === call.name && controlTools.has(item.name))
    if (!tool) return { status: 'unsupported' }
    const result = await tool.execute(call.id, args, signal)
    const output = JSON.parse(result.content[0].text)
    if (special) controls.recordAudit?.({ ...special, room: output.room, deviceName: output.name, outcomeStatus: output.status })
    // Service errors and raw HA attributes belong on the server, not in the model context.
    delete output.diagnostics
    delete output.message
    if (output.observed) output.observed = { state: output.observed.state }
    delete output.pendingId
    return output
}

export function controlMessage(result) {
    const target = [result.room, result.device || result.name].filter(Boolean).join(' · ')
    const messages = {
        updated: result.philipsDirect ? '已从净水器回读预设，出水仍需在机器上按键。' : 'Home Assistant 已确认设置生效。',
        already_set: '已经是这个状态，无需重复操作。',
        submitted: '指令已提交，设备状态尚未确认。',
        pending_confirmation: '请在「待确认操作」中核对并批准，尚未执行。',
        invalid_params: '参数无效，请核对设备支持的设置。',
        out_of_range: '超出了设备支持的范围，请换一个数值。',
        target_mismatch: '设备与本轮语音不匹配，请说清房间和设备名称。',
        forbidden: '此设备或操作禁止通过管家控制。',
        ambiguous: '匹配到多台设备，请说出具体房间和设备名称。',
        not_found: '没有找到支持此操作的设备。',
        already_requested: '本轮已处理过设备指令，未重复操作。',
        unconfirmed: '操作结果未确认，请先查询设备状态。',
        outcome_unknown: '操作结果未确认，请先查询设备状态。',
        unavailable: '设备暂不可用，请检查连接。',
        permission_denied: '当前账号无权执行此操作。',
        busy: '该设备正在处理其他指令。',
        rejected: '设备未接受本次操作。',
        unsupported: '设备不支持这项操作或档位。',
    }
    const detail = result.philipsDirect ? result.waterStatus || presetFailureMessage(result.status) : undefined
    const message = detail ?? messages[result.status] ?? '未执行，请再说一次房间、设备和具体操作。'
    return target ? target + ' · ' + message : message
}
