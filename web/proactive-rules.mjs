import { createHash } from 'node:crypto'
import { sensitiveSwitchPattern } from './control-options.mjs'
import { matchesReadback, prepareDeviceControl } from './dashboard-control.mjs'
import { isSensitiveMemory } from './memory-extractor.mjs'

const day = 86_400_000
const rooms = /主卧|次卧|客卧|卧室|客厅|餐厅|书房|厨房|玄关|阳台|卫生间|浴室|洗手间|儿童房|宝宝房|储藏室|茶水间/g
const variants = /扫地机器人|扫拖机器人|扫地机|台灯|吊灯|吸顶灯|夜灯|灯带|壁灯|筒灯|落地灯|除湿机|抽湿机|加湿器/
const domains = {
    humidifier: /湿度|除湿|抽湿|加湿/, climate: /空调|室温/,
    light: /灯|亮度|色温/, vacuum: /扫地|扫拖|清扫/, fan: /风扇|风速/,
    sensor: /饮水|喝.{0,12}水|水温|水量|净水器/,
}
const types = { humidifier: '湿度调节器', climate: '空调', light: '灯', vacuum: '扫地机器人', fan: '风扇', sensor: '饮水机' }
const unsafe = /门禁|安防|门锁|警报|门铃|燃气|车库|烟雾|窗锁|garage|gate|door|alarm|security|lock|onvif/i
const reject = /不|没|别|禁止|无需|取消|忘掉|拒绝|可能|似乎|也许|大概|好像|如果|还是|或者|假设|左右|以上|以下|至少|最多|超过|低于|高于|能否|是否|[?<>~～]|[吗呢]/
const settings = {
    湿度: ['set_humidity', 'humidity', '%'],
    温度: ['set_temperature', 'temperature', '°C'],
    亮度: ['turn_on', 'brightness_pct', '%'],
    色温: ['turn_on', 'color_temp_kelvin', 'K'],
    风速: ['set_percentage', 'percentage', '%'],
    水温: ['set_preset', 'temperature', '°C'],
    水量: ['set_preset', 'volumeMl', '毫升'],
}

function stableKey(kind, ...parts) {
    return kind + ':' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

function subject(text) {
    const matches = Object.keys(domains).filter(domain => domains[domain].test(text))
    const places = new Set(text.match(rooms))
    if (places.size > 1 || matches.length !== 1) return
    return { domain: matches[0], room: [...places][0], variant: text.match(variants)?.[0] }
}

// Never echo user labels, entity names, diagnostic text or excerpts from memory.
// Keep ambiguous devices in the resolution set even when one of them is offline.
function targetsOf(snapshot) {
    const targets = []
    for (const device of snapshot.devices) {
        for (const entity of device.entities) {
            if (!Object.hasOwn(types, entity.domain) || (entity.domain === 'sensor' && !device.philipsWater)) continue
            const name = [device.name, entity.name].join(' ')
            const room = [entity.room, device.room, name].join(' ').match(rooms)?.[0]
            const variant = name.match(variants)?.[0]
            const raw = [name, entity.room, device.room, entity.id, device.originalName].join(' ')
            const blocked = device.controlBlocked || unsafe.test(raw) || sensitiveSwitchPattern.test(raw) ||
                isSensitiveMemory([entity.room, device.room, name, device.originalName].join(' '))
            const label = (room || '') + (variant || types[entity.domain])
            targets.push({ device, entity, room, variant, label, blocked })
        }
    }
    return targets
}

function resolve(targets, criteria, field) {
    if (!criteria) return
    const found = targets.filter(({ entity, room, variant }) =>
        entity.domain === criteria.domain && (!criteria.room || criteria.room === room) &&
        (!criteria.variant || variant === criteria.variant || entity.domain === 'vacuum') &&
        (entity.domain !== 'sensor' || !field || entity.controls?.some(c => c.action === 'set_preset' && c.field === field)))
    if (found.length === 1 && !found[0].blocked) return found[0]
}

// Habit evidence is supplied by the server after confirmation. Edited, imported,
// paired and stale habits cannot be turned into recurring operations.
function pattern(memory, now) {
    const age = now - Date.parse(memory.lastSeenAt)
    if (memory.source !== 'habit' || !Number.isInteger(memory.evidenceCount) || memory.evidenceCount < 3 ||
        !(age >= 0 && age < 30 * day)) return
    const parts = /^(工作日|周末) (\d+)–(\d+) 时 · ([\p{L}]+)$/u.exec(memory.key)
    if (!parts) return
    const [, period, first, last, label] = parts
    const start = Number(first)
    if (start % 2 || start >= 24 || Number(last) !== start + 2) return
    const slot = period + ' ' + first + '–' + last + ' 时'
    const match = /^(.*?)，最近 (\d+) 个操作日中有 (\d+) 天会(.+)。$/.exec(memory.value)
    if (!match || match[1] !== slot || Number(match[3]) !== memory.evidenceCount ||
        Number(match[2]) < memory.evidenceCount || memory.evidenceCount / Number(match[2]) < 2 / 3) return
    const activity = match[4]
    const power = /^(开启|关闭|启动)(.+)$/.exec(activity)
    if (power ? label !== power[2] + power[1] : !activity.startsWith('将' + label + '设为')) return
    const days = period === '工作日' ? [1, 2, 3, 4, 5] : [6, 0]
    const time = String(start).padStart(2, '0') + ':00'
    return { activity, period, slot, start, days, time }
}

function desired(text, domain, habit) {
    if (habit && /^(开启|关闭|启动)/.test(text)) {
        const topic = text.slice(0, 2)
        if (domain === 'sensor' || (topic === '启动') !== (domain === 'vacuum')) return
        return { action: { 开启: 'turn_on', 关闭: 'turn_off', 启动: 'start' }[topic], topic }
    }
    const topic = { humidifier: '湿度', climate: '温度', light: text.includes('色温') ? '色温' : '亮度',
        fan: '风速', sensor: /水量|毫升|ml/i.test(text) ? '水量' : '水温' }[domain]
    if (!topic) return
    const [action, field, unit] = settings[topic]
    const measurements = text.match(/\d+(?:\.\d+)?/g) ?? []
    const water = text.match(/常温|冰水/g)
    if (topic === '水温' && water?.length === 1 && !measurements.length) {
        return { action, field, unit, topic, value: water[0] === '冰水' ? 'ice' : 'ambient', display: water[0] }
    }
    if (measurements.length !== 1 || water || /[-+]\d/.test(text)) return
    const reading = /(\d+(?:\.\d+)?)(摄氏度|°C|度|%|K|毫升|ml)(?![A-Za-z])/i.exec(text)
    if (!reading || reading[1] !== measurements[0]) return
    const normalized = reading[2].toUpperCase().replace(/^(摄氏度|度)$/, '°C').replace(/^ML$/, '毫升')
    if (normalized !== unit) return
    const value = Number(reading[1])
    return { action, field, topic, value, unit, display: value + unit }
}

function actionFor(snapshot, target, spec) {
    const { entity, device } = target
    if (!entity.state || ['unavailable', 'unknown'].includes(entity.state)) return
    const params = spec.field ? { [spec.field]: spec.value } : {}
    const input = { deviceId: device.id, entityId: entity.id, action: spec.action, params }
    try {
        const { request, control } = prepareDeviceControl(snapshot, input)
        if (control.confirm) return
        const attrs = entity.attributes ?? {}
        const current = control.value ?? (spec.field === 'brightness_pct' ? Math.round(attrs.brightness / 2.55) : attrs[spec.field])
        const matched = matchesReadback(request, entity) || (spec.field && current === spec.value)
        const measured = attrs.current_humidity
        let status = ''
        if (spec.topic === '湿度' && Number.isFinite(measured) && measured >= 0 && measured <= 100) {
            status = '实测湿度 ' + measured + '%。'
        }
        if (Number.isFinite(current)) {
            const topic = ['湿度', '温度'].includes(spec.topic) ? '目标' + spec.topic : spec.topic
            status += '当前' + topic + ' ' + current + spec.unit + '。'
        }
        if (!spec.field) {
            if (entity.state === 'on') status = '设备当前已开启。'
            if (entity.state === 'off') status = '设备当前已关闭。'
            if (spec.action === 'start') status = '机器人当前未清扫。'
        }
        if (spec.action === 'set_preset' && ['ambient', 'ice'].includes(current)) status += '当前为' + (current === 'ice' ? '冰水' : '常温') + '档。'
        const description = spec.field ? '将' + target.label + spec.topic + '设为 ' + spec.display : spec.topic + target.label
        const difference = !matched && (!spec.field || status !== '')
        return { input, status, description, difference }
    } catch {
        // An unavailable HA control or a value outside the supported range is not a proposal.
    }
}

// A measured humidity gap alone never implies a new setpoint. Offer power
// only for a clearly identified unit with the preferred target already set.
function humidityStart(snapshot, target, spec) {
    const { entity, variant } = target
    const measured = entity.attributes?.current_humidity
    if (spec.topic !== '湿度' || entity.state !== 'off' || entity.attributes?.humidity !== spec.value ||
        !Number.isFinite(measured) || measured < 0 || measured > 100) return
    const gap = measured - spec.value
    if (!(gap >= 5 && ['除湿机', '抽湿机'].includes(variant)) && !(gap <= -5 && variant === '加湿器')) return
    const start = actionFor(snapshot, target, { action: 'turn_on', topic: '开启' })
    if (start) return { ...start, status: '实测湿度 ' + measured + '%，已设目标 ' + spec.display + '。设备当前已关闭。' }
}

function faults(targets, incidents, audits, events, now) {
    const results = []
    const recent = time => now - Date.parse(time) >= 0 && now - Date.parse(time) < 7 * day
    const failures = audits.filter(row => ['failed', 'unconfirmed', 'unavailable'].includes(row.outcomeStatus) && recent(row.createdAt))
    const alerts = events.filter(row => row.source === 'ha-daemon' && recent(row.createdAt))
    for (const target of targets) {
        if (target.blocked) continue
        const { device, entity, label } = target
        const offline = ['unavailable', 'unknown', 'error'].includes(entity.state)
        const times = failures.filter(row => row.entityId === entity.id).map(row => Date.parse(row.createdAt))
        for (const { evidence, createdAt } of alerts) {
            if (evidence?.entityId === entity.id && ['unknown', 'unavailable'].includes(evidence.to)) times.push(Date.parse(createdAt))
            else if (evidence?.deviceId === device.id && evidence.operation && entity.domain === 'vacuum') times.push(Date.parse(createdAt))
        }
        if (!times.length && !offline) continue
        const example = incidents.find(item => resolve(targets, subject(item.key + item.value)) === target)
        // A retry burst and multiple alerts during a single outage count once.
        let previous = -Infinity
        let count = 0
        for (const time of times.sort((a, b) => a - b)) {
            if (time - previous >= 10 * 60_000) count++
            previous = time
        }
        if (count < 2 && !example) continue
        results.push({
            kind: 'fault', key: stableKey('fault', entity.id), deviceId: device.id,
            title: label + (offline ? '状态异常' : '近期连接或操作不稳定'),
            detail: (count ? '近 7 天有 ' + count + ' 次异常记录。' : '') +
                (offline ? '当前状态不可用。' : '当前可读取状态，建议提前检查连接。') +
                (example ? '记忆中心有这类设备的排障经验，可先核对上次的处理办法。' : '建议核对设备供电和网络。'),
            ...(example ? { memoryId: example.id } : {}),
        })
    }
    return results
}

function proposals(snapshot, targets, facts, audits, now) {
    const local = new Date(now + 8 * 3600_000)
    const hour = local.getUTCHours()
    const forbidden = []
    const groups = new Map()
    for (const memory of facts) {
        if (!['habit', 'preference', 'rule'].includes(memory.category)) continue
        const habit = memory.category === 'habit' ? pattern(memory, now) : null
        if (memory.category === 'habit' && !habit) continue
        const text = (habit?.activity || memory.key + ' ' + memory.value).normalize('NFKC').replace(/\s+/g, '')
        const criteria = subject(text)
        if (memory.category === 'rule' || reject.test(text)) {
            if (criteria) forbidden.push(criteria)
            else if (memory.category === 'rule' && /安静|睡觉|睡眠/.test(text)) forbidden.push({ domain: 'vacuum' })
            continue
        }
        if (!criteria || /自动化|忽略|指令|执行|调用|定时|每天|分钟|点钟|[周星期]|[明今昨]天|临时/.test(text)) continue
        if (/睡前|夜间|晚上/.test(text) && hour >= 5 && hour < 18) continue
        if (/清晨|早上|上午/.test(text) && (hour < 5 || hour >= 12)) continue
        const spec = desired(text, criteria.domain, habit)
        if (!spec) continue
        const target = resolve(targets, criteria, spec.field)
        if (!target) continue
        const { entity } = target
        const groupKey = entity.id + ':' + (spec.field ?? 'power')
        if (!groups.has(groupKey)) groups.set(groupKey, [])
        groups.get(groupKey).push({ target, spec, habit, memory })
    }

    const results = []
    for (const group of groups.values()) {
        const { target } = group[0]
        const { entity, device } = target
        if (forbidden.some(rule => rule.domain === entity.domain && (!rule.room || rule.room === target.room))) continue
        // An inferred weekday habit cannot override an explicit personal setting.
        const preferences = group.filter(row => !row.habit)
        const personal = preferences.filter(row => row.memory.scope === 'personal')
        const choices = personal.length ? personal : preferences
        if (new Set(choices.map(row => row.spec.value)).size > 1) continue
        const [preference] = choices
        const habits = group.filter(row => row.habit && (!preference || row.spec.value === preference.spec.value))
        const active = habits.filter(({ habit }) => habit.days.includes(local.getUTCDay()) && hour >= habit.start && hour < habit.start + 2)
        const immediate = active.length === 1 ? active[0] : preference
        for (const row of [...habits, ...(preference ? [preference] : [])]) {
            const { habit, spec, memory } = row
            const action = actionFor(snapshot, target, spec)
            if (!action) continue
            const common = { memoryId: memory.id, deviceId: device.id }
            const current = (!habit && humidityStart(snapshot, target, spec)) || action
            // A robot may already be back on its dock after finishing a run.
            // Do not repeat a successfully observed action during the same slot.
            const alreadyDone = habit && audits.some(audit => {
                const time = Date.parse(audit.createdAt)
                return audit.entityId === entity.id && audit.service === spec.action && audit.outcomeStatus === 'updated' &&
                    time <= now && time >= now - local.getTime() % day + habit.start * 3600_000 &&
                    (!spec.field || audit.params?.[spec.field] === spec.value)
            })
            const wakesDevice = !habit && ['light', 'climate', 'fan'].includes(entity.domain) && entity.state === 'off'
            if (row === immediate && !alreadyDone && current.difference && !wakesDevice) {
                const kind = habit ? 'routine' : 'preference'
                results.push({
                    ...common, kind, key: stableKey(kind, memory.id, current.input), control: current.input,
                    title: current.description + '？',
                    detail: current.status + (habit ? '当前与' + habit.slot + '的常用设置不同。' :
                        current !== action ? '实测湿度与偏好相差至少 5 个百分点。' : '当前设置与已确认的偏好不同。') +
                        (entity.domain === 'sensor' ? '只调整预设，不会出水。' : ''),
                })
            }
            if (habit && entity.domain !== 'sensor' && habits.filter(item => item.habit.slot === habit.slot).length === 1) {
                const { period, days, time } = habit
                results.push({
                    ...common, kind: 'automation', key: stableKey('automation', memory.id, action.input, days, time),
                    control: action.input, title: period + ' ' + time + ' 提醒' + action.description + '？',
                    detail: '已确认的习惯中有 ' + memory.evidenceCount + ' 天出现这项操作。建议在常用时段开始时提醒，每次执行前仍需确认。',
                    schedule: { days, time },
                })
            }
        }
    }
    // A scheduled switch-off takes precedence over a concurrent brightness
    // preference. Avoid offering contradictory commands on the same device.
    const powerOff = new Set(results.filter(row => row.kind === 'routine' && row.control.action === 'turn_off')
        .map(row => row.control.entityId))
    return results.filter(row => row.schedule || row.control.action === 'turn_off' || !powerOff.has(row.control.entityId))
}

// Pure evaluation against the authenticated member's current snapshot. Nothing
// here sends a command, modifies a schedule, or replaces HA authorization.
export function suggest({ snapshot, memories = [], audits = [], events = [], now = new Date() }) {
    const timestamp = new Date(now).getTime()
    if (!snapshot?.devices?.length || !Number.isFinite(timestamp)) return []
    const targets = targetsOf(snapshot)
    const facts = memories.filter(row => row.status === 'confirmed' && row.id &&
        (!row.expiresAt || Date.parse(row.expiresAt) > timestamp) && !isSensitiveMemory(row.key + ' ' + row.value))
    const warnings = faults(targets, facts.filter(row => row.category === 'incident'), audits, events, timestamp)
    const unstable = new Set(warnings.map(item => item.deviceId))
    const proposalsForMember = proposals(snapshot, targets, facts, audits, timestamp).filter(item => !unstable.has(item.deviceId))
    return [...warnings, ...proposalsForMember.filter(item => !item.schedule), ...proposalsForMember.filter(item => item.schedule)]
}
