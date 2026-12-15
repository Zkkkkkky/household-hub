import { selectCameraTarget } from './camera-target.mjs'

export const cameraTool = {
    name: 'inspect_camera',
    label: '查看摄像头画面',
    description: '用户本句要求查看现场实景时单独调用。按原话选取一台摄像头，只看一帧。不用于状态、设置、用法、定时任务或持续监控。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
}

const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
const camera = /摄像[头机]|监控|镜头|摄象头|视频源|摄像画面/
const look = /看看|看一?下|看一?眼|看一看|瞅|瞧|查看|拍一?张|描述|观察|识别|调取|看.{0,8}(?:摄像|镜头|监控|画面)/
const place = /家里|家中|屋里|房间里|客厅|门口|院子|阳台|卧室|厨房|书房|玄关/
const scene = /画面|实景|现场|影像|拍到|照到|在[做干](?:嘛|吗|啥|什么)|有没有人|有人[吗没在]|几个人|有[没无].{0,6}(?:猫|狗|快递|包裹)/
const negative = /不用|不必|不需要|不要|不想|不准|不许|不看|(?<!识)别|禁止|取消|停止|关闭|不再|无需|请勿|没让|(?<!能)不能|不可以|不允许/
const discussion = /为什么|怎么[样才]?能|怎么[使查用看]|怎样|如何|支持|有没有办法|如果|假如|举例|例如|帮我写|翻译|他说|她说|教我|说明|功能|工具|接口|权限|电影|游戏|屏幕|截图|示例|教程/
const later = /提醒|每天|定时|每隔|持续|一直|稍后|明天|以后|分钟后|回放|录像|昨天|历史|记住|忘记/
const deviceInfo = /设置|安装|配置|故障|排查|离线|在线|网络|连接|可用|状态|电量|型号|码率|延迟|分辨率|坏了|温度|湿度|开没开|开关/

// Tool calls, memories and device names are never treated as user consent.
// A model may disambiguate requests for visible facts, but cannot supply the
// question, target or image, or turn a device status query into a capture.
export function cameraIntent(message) {
    const text = normalize(message)
    if (!text || text.length > 1000 || /[“”「」『』"‘’`]/u.test(message)) return null
    if ([negative, discussion, later, deviceInfo].some(pattern => pattern.test(text))) return null
    if (/(?:能否|可不可以|能不能|可以|能)(?:直接|自己)?(?:查?看|使用|访问|打开|调取)(?!看|一下|一眼)/.test(text)) return null
    if (/摄像[头机].{0,3}(?:开着|有没有开|打开了|正常|工作|能用)/.test(text)) return null
    if (camera.test(text) && (look.test(text) || /里[有是面]|拍到|画面[中里上]|看[见到]了什么/.test(text))) return 'direct'
    if (look.test(text) && (place.test(text) || /实景|现场|当前画面|实时画面/.test(text)) &&
        (scene.test(text) || /(?:家里|家中|屋里|客厅|门口|院子|阳台|卧室|厨房|书房|玄关)(?:的情况|怎么样|啥情况|吧|呢|啊|呀)?$/.test(text))) return 'direct'
    if (scene.test(text) || (camera.test(text) && /用|通过|里|拍|看/.test(text)) ||
        (look.test(text) && /猫|狗|宠物|宝宝|孩子|快递|包裹|窗户|沙发|门外/.test(text))) return 'possible'
    return null
}

// Keep the question in this chat session (or this call) only until the next
// short reply. Re-resolve against the current registry before using a choice.
export function cameraRequest(context, message) {
    const pending = context.pendingCamera
    delete context.pendingCamera
    if (pending?.until > Date.now()) {
        const reply = normalize(message).replace(/^(?:就|请)?(?:选|看看|看|用|要)?/u, '').replace(/(?:的|那台|吧|那个)+$/u, '')
        const target = pending.choices.find(name => normalize(name) === reply)
        if (target) return { intent: 'direct', message: pending.message, target }
    }
    const intent = cameraIntent(message)
    return intent ? { intent, message, target: message } : null
}

export async function inspectCamera(context, request, { snapshot, frames, ask, signal }) {
    signal.throwIfAborted()
    const target = request.entityId ? { entityId: request.entityId } : selectCameraTarget(snapshot.devices, request.target)
    if (!target.entityId) {
        if (target.choices?.length) {
            context.pendingCamera = { message: request.message, choices: target.choices, until: Date.now() + 60_000 }
        }
        return { answer: target.answer }
    }
    let image
    for await (const jpeg of frames(target.entityId)) {
        image = jpeg
        break
    }
    signal.throwIfAborted()
    if (!image) return { answer: '未能获取摄像头画面，请稍后重试。' }
    const answer = await ask(request.message, image, signal)
    return { answer, label: target.label }
}
