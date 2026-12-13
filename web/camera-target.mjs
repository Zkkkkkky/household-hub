const commonRooms = '客厅 餐厅 厨房 卧室 主卧 次卧 儿童房 书房 玄关 门口 阳台 走廊 车库 院子 卫生间 浴室 阁楼 地下室'.split(' ')
const cameraSuffix = /(?:摄像头|摄像机|监控|镜头)$/u
const normalize = value => (value || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
const roomName = value => value === '未分配房间' ? '' : value

function sourceNumber(entity, index) {
    // ONVIF's PROFILE_000 is shown as 视频源 1 in the call picker.
    const profile = /^PROFILE_(\d+)$/i.exec(entity.name)
    if (profile) return Number(profile[1]) + 1
    return Number(/视频源(\d+)$/u.exec(normalize(entity.name))?.[1]) || index + 1
}

function requestedSource(text) {
    const match = /视频源([\d一二三四五六七八九]+)|第([\d一二三四五六七八九]+)(?:路|个视频源)/u.exec(text)
    const number = match?.[1] || match?.[2]
    if (!number) return null
    return /^\d+$/.test(number) ? Number(number) : '〇一二三四五六七八九'.indexOf(number)
}

function namedCamera(message) {
    // An unrecognised target in “看看阁楼的摄像头” must not select the
    // household's only available camera by default.
    const match = /(?:看看|看一看|看一下|看一眼|看下|看|打开|从|用|通过|调取|调用|描述)([^，。！？,.!?]{0,16}?)(?:摄像头|摄像机|监控|镜头)/u.exec(message)
    return normalize(match?.[1])
        .replace(/^(?:从|通过|用)/u, '')
        .replace(/家里面?|家中|我家|现在|当前|默认|唯一|这台|那台|一下|一个|在线|可用|的|里|那边|视频源\d+/gu, '')
}

function askWhichCamera(matches, available) {
    const labels = [...new Set(available.map(match => match.label))].slice(0, 6)
    const options = new Set(available.flatMap(({ area, device, label }) =>
        [area, device.name, label, device.name?.replace(cameraSuffix, '')].filter(Boolean)))
    const choices = [...options].filter(name => !/^(?:摄像头|摄像机|监控|镜头)$/u.test(name) &&
        new Set(matches.filter(match => normalize(match.label).includes(normalize(name)))
            .map(match => match.device)).size === 1)
    if (!choices.length) return { answer: '有多台同名摄像头，请先在 Home Assistant 中为它们设置不同名称。' }
    return { answer: '想看哪台摄像头？当前可用的是' + labels.join('、') + '。', choices }
}

// Resolve the user's own words against this member's current HA registry.
// Keep offline cameras in the name lookup so a request cannot silently move
// to another room when the requested camera goes offline.
export function selectCameraTarget(devices, message) {
    const text = normalize(message)
    const source = requestedSource(text)
    const names = new Set(commonRooms)
    const candidates = []
    for (const device of devices) {
        const room = roomName(device.room)
        if (room) names.add(normalize(room))
        const cameras = device.entities.filter(entity => entity.domain === 'camera')
        if (!cameras.length) continue
        const name = device.name || '摄像头'
        const alias = normalize(name).replace(cameraSuffix, '')
        if (alias) names.add(alias)
        for (const [index, entity] of cameras.entries()) {
            const area = roomName(entity.room) || room
            if (area) names.add(normalize(area))
            const available = entity.visionCamera === true && ['idle', 'streaming', 'recording'].includes(entity.state) &&
                /^camera\.[a-z0-9_]+$/.test(entity.id)
            const label = area && !name.includes(area) ? area + ' · ' + name : name
            candidates.push({ device, entity, area, label, available, number: sourceNumber(entity, index) })
        }
    }
    if (!candidates.some(camera => camera.available)) return { answer: '暂时没有可查看画面的在线摄像头。' }

    const targets = [...names].filter(name => name && text.includes(name))
    const named = namedCamera(message)
    if (named) targets.push(named)
    const matches = candidates.filter(({ label, number }) => {
        const key = normalize(label)
        return targets.every(target => key.includes(target)) && (source === null || number === source)
    })
    const available = matches.filter(camera => camera.available)
    if (!available.length) return { answer: '找不到对应的在线摄像头或视频源，请确认房间和设备名称。' }

    // A named room can contain another, offline camera. Ask rather than silently
    // switching views. Multiple profiles on the same device are interchangeable.
    const first = available[0]
    const possible = targets.length ? matches : available
    if (possible.some(match => match.device !== first.device)) return askWhichCamera(matches, available)
    return { entityId: first.entity.id, label: first.label }
}
