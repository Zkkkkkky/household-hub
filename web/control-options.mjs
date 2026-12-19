// The dashboard and POST handler use the same controls derived from a fresh HA snapshot.
// Feature flags are scoped to each domain, as in homeassistant/components/*/const.py.
export const sensitiveSwitchPattern = /路由器|router|网关|gateway|\bnas\b|冰箱|冰柜|fridge|鱼缸|总闸|断路器|空开|监控|摄像头|camera|服务器|server|主机|童锁|物理控制锁|controls_locked|child_lock/iu
export const protectedDomains = new Set(['lock', 'alarm_control_panel', 'camera'])
const privateCovers = new Set(['door', 'garage', 'gate'])
export function isProtectedEntry(entry, state) {
    const domain = entry.entity_id.split('.')[0]
    return entry.platform === 'onvif' || protectedDomains.has(domain) ||
        (domain === 'cover' && [state?.attributes?.device_class, entry.device_class, entry.original_device_class]
            .some((kind) => privateCovers.has(kind)))
}
const modeNames = new Map(Object.entries({
    off: '关闭', heat: '制热', cool: '制冷', heat_cool: '自动制冷制热', auto: '自动',
    dry: '除湿', fan_only: '送风', sleep: '睡眠', normal: '标准', eco: '节能', boost: '强力',
    comfort: '舒适', low: '低速', medium: '中速', high: '高速', silent: '静音',
    ambient: '常温', ice: '冰水',
}))
const tvKeys = new Map(Object.entries({
    turn_on: '开机', press_home: '主页', press_menu: '菜单', press_back: '返回',
    press_left: '向左', press_right: '向右', press_up: '向上', press_down: '向下',
    press_ok: '确定', press_play: '播放', press_pause: '暂停',
    volume_up: '音量加', volume_down: '音量减',
}))

function list(values) {
    return Array.isArray(values) ? values : []
}

function names(values) {
    return list(values).filter((name) => typeof name === 'string' && name.trim() && name.length <= 100)
}

function options(values, unit = '') {
    return [...new Set(values)].map((value) => ({
        value, label: modeNames.get(value) ?? `${value}${unit}`,
    }))
}

export function waterOptions(key, attrs, state) {
    const temperature = key === 'preset_temperature'
    if (!temperature && key !== 'preset_volume') return []
    const choices = temperature
        ? [...options(names(attrs.available_temperature_modes).filter((v) => ['ambient', 'ice'].includes(v))),
            ...options(list(attrs.available_temperature_c).filter((v) => Number.isInteger(v) && v >= 0 && v <= 100), ' °C')]
        : options(list(attrs.available_volume_ml).filter((v) => Number.isInteger(v) && v > 0 && v <= 9999), ' mL')
    if (!choices.length) return []
    const selected = choices.find((item) => item.label === state || String(item.value) === state)
    return [{
        action: 'set_preset', label: temperature ? '预设水温' : '预设水量',
        field: temperature ? 'temperature' : 'volumeMl', options: choices, value: selected?.value,
    }]
}

function controlsFor(device, entity, entry, raw) {
    const { domain, state, id } = entity
    if (!raw || state === 'unavailable' || raw.attributes?.restored || device.controlBlocked) return []
    const a = raw.attributes ?? {}
    const flags = Number.isInteger(a.supported_features) ? a.supported_features : 0
    const controls = []
    function button(action, label, bit = 0) {
        if (!bit || (flags & bit)) controls.push({ action, label })
    }
    function power(on, off) {
        button('turn_on', '开启', on)
        button('turn_off', '关闭', off)
    }
    function range(action, label, field, min, max, step, unit, value) {
        if (![min, max, step].every(Number.isFinite) || max <= min || step <= 0 || step > max - min) return
        controls.push({ action, label, field, min, max, step, unit,
            value: Number.isFinite(value) && value >= min && value <= max ? value : undefined })
    }
    function choice(action, label, field, values, value) {
        const entries = options(names(values))
        if (entries.length) controls.push({ action, label, field, options: entries, value })
    }

    if (domain === 'sensor' && entry.platform === 'household_philips_water') {
        return waterOptions(entry.translation_key, a, state)
    }
    if (domain === 'button' && entry.platform === 'xiaomi_home') {
        // A first press has no previous timestamp. Never expose generic buttons (reset, toggle, etc.).
        const tv = device.entities.some((e) => e.domain === 'media_player' && e.attributes.device_class === 'tv')
        const key = /_(turn_on|press_[a-z]+|volume_up|volume_down)_a_\d+_\d+$/u.exec(id)?.[1]
        if (tv && tvKeys.has(key)) button('press', tvKeys.get(key))
        return controls
    }
    if (state === 'unknown' && domain !== 'media_player') return []
    switch (domain) {
        case 'switch':
            power()
            if (sensitiveSwitchPattern.test([device.name, entity.name, entry.original_name, id].join(' '))) {
                for (const control of controls) control.confirm = true
            }
            break
        case 'light': {
            power()
            const modes = names(a.supported_color_modes)
            if (modes.some((mode) => ['brightness', 'color_temp', 'hs', 'xy', 'rgb', 'rgbw', 'rgbww', 'white'].includes(mode))) {
                range('turn_on', '开启并调节亮度', 'brightness_pct', 1, 100, 1, '%', Math.round(a.brightness / 2.55))
            }
            if (modes.includes('color_temp')) {
                range('turn_on', '开启并调节色温', 'color_temp_kelvin', a.min_color_temp_kelvin, a.max_color_temp_kelvin, 1, 'K', a.color_temp_kelvin)
            }
            if (flags & 4) choice('turn_on', '灯光效果', 'effect', a.effect_list, a.effect)
            break
        }
        case 'humidifier':
            power()
            if (Number.isInteger(a.min_humidity) && Number.isInteger(a.max_humidity) && a.min_humidity >= 0 && a.max_humidity <= 100) {
                range('set_humidity', '目标湿度', 'humidity', a.min_humidity, a.max_humidity, 1, '%', a.humidity)
            }
            if (flags & 1) choice('set_mode', '运行模式', 'mode', a.available_modes, a.mode)
            break
        case 'climate':
        case 'water_heater': {
            const climate = domain === 'climate'
            if (climate) {
                power(256, 128)
                choice('set_hvac_mode', '空调模式', 'hvac_mode', a.hvac_modes, state)
                if (flags & 8) choice('set_fan_mode', '风速模式', 'fan_mode', a.fan_modes, a.fan_mode)
            } else power(8, 8)
            if ((flags & 1) && (!a.temperature_unit || a.temperature_unit === '°C')) {
                range('set_temperature', '目标温度', 'temperature', Math.max(climate ? 10 : 20, a.min_temp),
                    Math.min(climate ? 35 : 75, a.max_temp), a.target_temp_step ?? 1, '°C', a.temperature)
            }
            break
        }
        case 'fan':
            power(32, 16)
            if (flags & 1) range('set_percentage', '风速', 'percentage', 0, 100, 1, '%', a.percentage)
            if (flags & 8) choice('set_preset_mode', '运行模式', 'preset_mode', a.preset_modes, a.preset_mode)
            break
        case 'cover':
            button('open_cover', '打开', 1)
            button('stop_cover', '停止', 8)
            button('close_cover', '关闭', 2)
            if (flags & 4) range('set_cover_position', '打开比例', 'position', 0, 100, 1, '%', a.current_position)
            break
        case 'media_player':
            power(128, 256)
            button('media_play', '播放', 16384)
            button('media_pause', '暂停', 1)
            button('media_stop', '停止', 4096)
            if (flags & 4) range('volume_set', '音量', 'volume_pct', 0, 100, 1, '%', Math.round(a.volume_level * 100))
            if (flags & 8) controls.push({ action: 'volume_mute', label: '静音', field: 'is_volume_muted',
                options: [{ value: true, label: '静音' }, { value: false, label: '恢复声音' }], value: a.is_volume_muted })
            if (flags & 2048) choice('select_source', '输入源', 'source', a.source_list, a.source)
            break
        case 'vacuum':
            if (state === 'paused') button('resume', '继续清扫', 8192)
            else if (['idle', 'docked'].includes(state)) {
                button('start', entry.platform === 'household_ecovacs' ? '全屋扫拖' : '开始清扫', 8192)
            }
            if (state === 'cleaning') button('pause', '暂停', 4)
            if (!['idle', 'docked'].includes(state)) button('stop', '停止', 8)
            if (state !== 'docked') button('return_to_base', '回充', 16)
            button('locate', '定位', 512)
            break
        case 'number':
            if (entry.platform === 'xiaomi_home' && /_delay_time_p_\d+_\d+$/u.test(id) &&
                device.entities.some((e) => e.domain === 'humidifier')) {
                range('set_value', '延时时间', 'value', a.min, a.max, a.step, entity.unit ?? '', Number(state))
            }
            break
    }
    return controls
}

export function addControlOptions(device, registry, states) {
    for (const entity of device.entities) {
        const controls = controlsFor(device, entity, registry.get(entity.id), states.get(entity.id))
        if (controls.length) entity.controls = controls
    }
    const available = device.entities.some((entity) => entity.controls)
    if (device.controlBlocked) device.controlNote = '摄像头、门禁或安防设备仅供查看。'
    else if (device.philipsWater) {
        device.controlNote = available ? '只调整预设，出水仍需在机器上按键。'
            : '尚未取得可选档位，请检查饮水机连接和水健康集成版本。'
    } else if (!available && device.entities.length) {
        const vacuum = device.entities.find((entity) => registry.get(entity.id).platform === 'household_ecovacs')
        const errors = vacuum && states.get(vacuum.id)?.attributes?.vendor_api_errors
        const code = list(errors).find((error) => error?.operation === 'GetWorkState')?.code
        if (vacuum?.state === 'unknown' && Number.isInteger(code)) {
            device.controlNote = `科沃斯未返回工作状态（错误码 ${code}）。请在科沃斯 App 核对机器人状态，恢复后刷新。`
        } else if (device.entities.some((entity) => entity.domain === 'media_player' && entity.state === 'unavailable')) {
            device.controlNote = 'Home Assistant 暂时无法连接播放器。请检查设备和米家连接，恢复后刷新。'
        } else if (device.entities.every((entity) => ['unavailable', 'unknown'].includes(entity.state))) {
            device.controlNote = '设备状态暂不可用，恢复后请刷新。'
        } else if (vacuum) {
            device.controlNote = '当前科沃斯集成仅上报状态，请更新集成并重启 Home Assistant。'
        } else device.controlNote = '这台设备暂未提供可用的控制项。'
    }
}
