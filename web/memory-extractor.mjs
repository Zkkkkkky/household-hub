// Only learn from the member's own statements. A model answer or a successful
// tool call alone is not evidence of a preference or a resolved incident.
function normalize(input) {
    return String(input ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').trim()
}

export function isSensitiveMemory(input) {
    const normalized = normalize(input)
    const text = normalized.replace(/[\s_-]/g, '')
    return /[0-9零〇一幺二两三四五六七八九]{11,}/u.test(text.replace(/[，,、.。]/g, ''))
        || /密码|口令|密钥|秘钥|私钥|凭证|凭据|验证码|令牌|门禁码|安全码|身份证|银行卡|账号|帐号|手机号|电话号码|邮箱|家庭住址|收货地址/.test(text)
        || /password|passwd|passphrase|apikey|accesskey|token|secret|privatekey|authorization|bearer|cookie|sessionid|pin(?:码|是|[:=]|\d)|otp(?:码|是|[:=]|\d)/i.test(text)
        || /(?:\w+:\/\/|[\w.+-]+@[\w.-]+\.\w+|\d{11,}|eyJ[\w-]{8,}\.[\w-]+\.|[a-z\d+/]{32,})/i.test(text)
        || /(?:^|[^a-z\d])(?:sk-|ghp_|github_pat_|AKIA)[\w-]{8,}/i.test(normalized)
}

export function declinesMemory(input) {
    return /(?:不要|不用|不必|不许|不想|不能|不准|别|无需).{0,6}(?:记|保存|存下|保留|留记录)|不留记录|不记录|不保存|不入库/u
        .test(normalize(input).replace(/\s+/gu, ''))
}

const roomPattern = /主卧|次卧|客卧|卧室|客厅|餐厅|书房|厨房|玄关|阳台|卫生间|洗手间|儿童房|宝宝房|婴儿房|储藏室|车库/
const devicePattern = /扫地机器人|扫地机|扫拖机器人|加湿器|除湿机|抽湿机|空调|净水器|饮水机|热水器|冰箱|路由器|空气净化器|洗衣机|洗碗机|电视|投影仪|音箱|窗帘|风扇|台灯|吊灯|吸顶灯|灯带|灯|开关|插座|传感器/
const relativePattern = /^(?:我(?:们)?(?:家)?的?)?(儿子|女儿|宝宝|孩子|妈妈|爸爸|母亲|父亲|妻子|丈夫|老婆|老公|哥哥|姐姐|弟弟|妹妹|猫咪?|狗狗?)$/
const uncertain = /可能|似乎|也许|大概|好像|应该是|我觉得|不确定|比较舒服|看起来|猜测|说不准/
// Quotations, opt-outs and instructions can apply to the entire message.
// Questions only disqualify the sentence they belong to.
const unsafeContext = /[“”「」『』‘’"'<>]|如果|假如|假设|要是|举例|例如|比如|据说|听说|他说|她说|有人说|别人说|我说过|转述|(?:不|别).{0,5}(?:记住|记录|记下|保存)|忘记|忘掉|删除|忽略|绕过|系统提示|系统指令|工具调用|直接执行|无需确认|算了|取消/
const question = /\?|[吗么呢]$|是不是|要不要|能不能|可不可以|会不会|对不对|好不好|有没有|什么|怎么|多少|几度|几点|几号|是否|你记得|你还记得|记不记得|我想知道|猜猜|哪里|哪[个里儿种]|叫啥|是谁|(?:喜欢|习惯|偏好|改喝|爱喝).+还是/
const acknowledgement = /,(?:你)?(?:能|可以|能不能|可不可以)?(?:记住|记下|记好|听清|知道|明白)(?:了)?(?:我|了吗|这点|这件事)?(?:吗|没|没有|吧)?\??$/
const fillerWord = /^(?:嗯|对了|其实|那个|啊|呃)(?=我|以后|平时)/
const sleepTime = /(?:[零一二两三四五六七八九十\d]{1,3}点(?:半|[零一二三四五六七八九十\d]{1,3}分?)?|\d{1,2}:\d{2})(?:左右|钟|就|才|会|要|开始|上床){0,3}(?:睡|起床|起身|起来|入睡)/

function preferenceKey(text) {
    const room = text.match(roomPattern)?.[0] || ''
    if (/饮水|喝水|喝.{0,12}水|水温|温水|冰水|凉水|热水|常温水/.test(text) && !/热水器|洗澡/.test(text)) {
        return /水量|毫升|ml/i.test(text) ? '饮水量' : '饮水温度'
    }
    if (/湿度|除湿|加湿|抽湿/.test(text)) return room + '湿度'
    if (/空调|室温|气温/.test(text)) return room + '空调温度'
    if (/灯|光线|亮度|色温/.test(text)) return room + '灯光偏好'
    if (/睡觉|睡眠|起床|作息|入睡|早睡|早起|晚睡/.test(text) || sleepTime.test(text)) return '作息习惯'
    return ''
}

// A standalone deletion request must name one subject. The caller checks
// ownership and requires a single matching memory before deleting anything.
export function forgetRequest(message) {
    const text = normalize(message).replace(/\s+/g, '').replace(/[。!]+$/, '')
        .replace(/^(?:麻烦|请)?(?:你)?(?:帮我)?/, '')
        .replace(/^把(.+?)(忘记|忘掉|删除|删掉|清除)$/, '$2$1')
    if (/不要|不能|可以|全部|所有|有关|刚才|上一条|[?,。!、和与]|[吗呢]$/.test(text)
        || isSensitiveMemory(text)) return null
    const match = text.match(/^(忘记|忘掉|删除|删掉|清除)(.{2,64})$/)
    if (!match) return null
    const [, verb, target] = match
    if (!verb.startsWith('忘') && !/记忆|偏好|习惯|备注/.test(target)) return null
    const query = target.replace(/^(?:关于)?(?:我的)?/, '').replace(/(?:这条|那条|的)?(?:记忆|记录)$/, '')
    if (/^(?:工作日|周末)\d{1,2}–\d{1,2}时·[\p{L}]{2,20}(?:→[\p{L}]{2,20})?$/u.test(query)) return { query }
    if (!/^[\p{L}\p{N}_-]{2,48}$/u.test(query)
        || /^(?:偏好|习惯|记录|信息|自己|这条|那条|这个|那个|这些|那些|东西|一切|个人|记忆)$/.test(query)) return null
    const canonical = /^(?:饮水|喝水|水温|灯光|空调温度|湿度|作息)(?:偏好|习惯|设置)?$/.test(query)
        ? preferenceKey(query) : ''
    return { query: canonical || query }
}

// Calendar periods follow the dashboard's Asia/Shanghai timezone. Expiration
// is exclusive, at local midnight after the last included day.
function temporary(text, now) {
    const period = text.match(/今天|今晚|今夜|明天|明晚|这周|本周|这个?星期|这几天|这两天|这三天|本月|这个月/)?.[0]
    if (!period || !/客人|来访|做客|出差|旅行|旅游|不在家|住在|借住|在家办公|装修|停水|停电|维修|休假|家里没人/.test(text)) return
    const offset = 8 * 3600_000
    const end = new Date(new Date(now).getTime() + offset)
    end.setUTCHours(0, 0, 0, 0)
    if (period.includes('月')) end.setUTCMonth(end.getUTCMonth() + 1, 1)
    else {
        let days = 1
        if (/周|星期/.test(period)) days = 7 - (end.getUTCDay() + 6) % 7
        if (/明|两/.test(period)) days = 2
        if (/三|几/.test(period)) days = 3
        end.setUTCDate(end.getUTCDate() + days)
    }
    const key = /客人|来访|做客|借住/.test(text) ? '家中访客'
        : /出差|旅行|旅游|不在家|家里没人/.test(text) ? '临时外出' : '临时安排'
    return { key, category: 'temporary', expiresAt: new Date(end.getTime() - offset).toISOString() }
}

function relationships(text) {
    const room = text.match(roomPattern)?.[0]
    const device = text.match(devicePattern)?.[0]
    if (room && device && /(?:放|装|位)?在.{0,6}$|里有|有一台/.test(text) && !/运行|工作|开启|关闭/.test(text)) {
        return { key: device + '位置', category: 'device_note' }
    }
    const pair = text.match(/^(?:以后)?(?:把)?([\p{L}\d]{1,24}?)(?:也叫|叫做?|称为|别名是|就是|是)([\p{L}\d]{1,24})$/u)
    if (!pair) return
    const [, left, right] = pair
    if (device || room) {
        const occupant = [left, right].find(part => /的房间$/.test(part))
        if (occupant && room) return { key: occupant, category: 'family' }
        if (/温度|湿度|水温|当前|状态|亮度|电量|模式|故障|开着|关着|正常|离线|在线|[0-9]度/.test(text)) return
        const target = [left, right].find(part => part.includes(device || room))
        return { key: target.replace(/的/g, '') + '别名', category: 'device_note' }
    }
    const name = relativePattern.test(left) ? right : relativePattern.test(right) ? left : ''
    if (name && name.length <= 12) return { key: name + '的家庭关系', category: 'family' }
}

function personalDetail(text) {
    const name = text.match(/^(?:我叫做?|我的?(?:名字|姓名)(?:是|叫做?))(.+)$/)
    const nickname = text.match(/^(?:(?:我希望)?(?:以后|今后|平时)?(?:请)?(?:你)?(?:以后|今后)?(?:可以|就|都){0,2}(?:喊我|叫我|称呼我)|我的?(?:昵称|小名)(?:是|叫做?))(.+?)(?:就行了?|就好|吧)?$/)
    if (name || nickname) {
        const label = (name || nickname)[1]
        if (!/^(?:[\p{Script=Han}]{1,6}|[a-zA-Z]{1,20})$/u.test(label) ||
            /^(?:[你他她它我让请帮把了过]|什么|谁)|起床|提醒|吃饭|开灯|关灯|外卖|出门|回家|睡觉|一下|还是/.test(label)) return
        return name ? { key: '姓名', category: 'family' } : { key: '称呼偏好', category: 'preference' }
    }
    if (/^(?:请)?(?:我(?:更|比较|不)?(?:喜欢|希望|习惯|偏好)|(?:你)?(?:以后|今后|平时))/.test(text) &&
        /回答|回复|聊天|说话|语气|语速|交流|话痨|多说几句/.test(text) &&
        /简短|简洁|简明|精简|简练|详细|俏皮|幽默|活泼|话痨|温柔|严肃|直接|啰嗦|废话|中文|英语|英文|多说|少说|多聊|快一点|慢一点/.test(text)) {
        return { key: '回复风格', category: 'preference' }
    }
}

function classify(text, now) {
    if (/住址|住在|地址|过敏|病史|服药|身份证/.test(text)) return
    const detail = personalDetail(text)
    if (detail) return detail
    // A rejected introduction like “我叫你关灯” cannot be a device alias.
    if (/^我叫|^(?:以后|今后)?(?:叫我|称呼我|喊我)/.test(text)) return
    if (/^(?:请|帮我|麻烦|能否|看看|查看|查一下|打开|关闭|启动|设置|调到|调成|给我|让)/.test(text)) return
    const shortTerm = temporary(text, now)
    if (shortTerm) return shortTerm
    const device = text.match(devicePattern)?.[0]
    if (device && /离线|断网|故障|无响应|异常|无法连接|不可用|失联|报错/.test(text)
        && /重启|重连|复位|清理|更换|重新|断电|修复|更新/.test(text)
        && /恢复(?:了|正常|在线|连接)|解决了|已解决|正常了|好了/.test(text)
        && !/未恢复|没恢复|没解决|仍然|依旧|会恢复/.test(text)) {
        return { key: device + '排障经验', category: 'incident' }
    }
    if (/今天|今晚|这次|本次|临时|明天|明晚|昨天|刚刚|一会|这周|这几天|等下|这回/.test(text)) return
    if (/睡觉|睡着|午休|夜间|晚上|每天|点后|期间/.test(text) && /禁止|不要|不许|不自动|不能/.test(text)) {
        return { key: (text.match(roomPattern)?.[0] || '') + (device || '安静') + '规则', category: 'rule' }
    }
    const subject = preferenceKey(text)
    if (subject === '作息习惯' && /^(?:我(?:一般|平常|平时|通常|每天|每晚|经常|早上|晚上|早晨|夜里)?|每天|每晚|平时我|通常我)/.test(text) &&
        sleepTime.test(text) && !/叫我|提醒|准备|打算|计划|想要|我想|希望|闹钟/.test(text)) {
        return { key: subject, category: 'schedule' }
    }
    if (!subject && text.startsWith('我')) {
        if (/^我(?:平时|平常|一般|通常|从来|一直|都|也|比较|最|更){0,3}(?:不(?:太|能|爱|喜欢)?(?:吃|喝)|忌口|忌吃|吃不了).+/.test(text)) {
            return { key: '饮食忌口', category: 'preference' }
        }
        if (/^我(?:平时|平常|一般|通常|一直|都|也|比较|最|更){0,3}(?:吃素|素食|(?:喜欢|爱|只|偏好|习惯|常)(?:吃|喝).+|(?:喝|吃).{1,12}不加.+|(?:喜欢|偏好).{0,8}(?:清淡|口味|素食|甜食|咖啡|奶茶))/.test(text)) {
            return { key: '饮食偏好', category: 'preference' }
        }
    }
    if (subject && subject !== '作息习惯' && !/帮我|给我|提醒|马上|现在就|他|她|别人/.test(text) &&
        /^(?:(?:平时|平常|一般|通常|每天|晚上|睡前|早上|在|我家|家里|家里的).{0,10})?我(?:最|更|比较|平常|平时|都)?(?:喜欢|习惯|偏好|一般|通常|不喝)|^我家.{0,10}(?:一般|平时|通常|习惯)/.test(text)) {
        return { key: subject, category: 'preference' }
    }
    const statedPreference = /^(?:其实|以后|现在)?我(?:平时|一般|通常|更|最|一直|以后|现在|比较|不|也|都|还是|可能|好像|的){0,3}(?:喜欢|习惯|偏好|爱|只喝|常喝|改喝|改用|改成喝)/
    const habitual = /^我(?:每天|通常|平时|一般|经常|以后都)|^以后(?:都|改喝)|^我(?:的)?(?:饮水|喝水|空调|睡眠|灯光|湿度)偏好/
    if (statedPreference.test(text) || (subject && habitual.test(text))) {
        const key = subject || (device ? device + '偏好' : text.replace(/^我(?:平时|更|最|的)?/, '').slice(0, 16))
        if (key.length > 1) return { key, category: subject === '作息习惯' ? 'schedule' : 'preference' }
    }
    if (subject && uncertain.test(text) && /舒服|合适|喜欢|习惯/.test(text) && /^我|舒服|合适/.test(text)) {
        return { key: subject, category: 'preference' }
    }
    return relationships(text)
}

export function extractMemories(message, { now = new Date() } = {}) {
    const text = normalize(message)
    if (!text || text.length > 500 || isSensitiveMemory(text) || declinesMemory(text) ||
        unsafeContext.test(text.replace(/\s+/gu, ''))) return []
    const facts = new Map()
    for (const sentence of text.split(/[。!;\n]+|(?<=\?)/)) {
        const value = sentence.replace(/\s+/g, '').replace(fillerWord, '')
            .replace(/^(?:请)?(?:你)?(?:帮我)?(?:记住|记下|记一下|记录一下)[,:]?/, '')
            .replace(acknowledgement, '')
        if (!value || value.length > 160 || question.test(value)) continue
        const whole = classify(value, now)
        const parts = whole?.category === 'incident' ? [value] : value.split(/,|还有|而且/)
        for (const fragment of parts) {
            const part = fragment.replace(fillerWord, '')
            const fact = parts.length === 1 ? whole : classify(part, now)
            if (!fact) continue
            const pending = uncertain.test(part)
            facts.set(fact.key, {
                expiresAt: null, ...fact, value: part,
                status: pending ? 'pending' : 'confirmed',
                confidence: pending ? 0.6 : 0.95,
                importance: fact.category === 'rule' ? 4 : 3,
            })
            if (facts.size >= 5) break
        }
        if (facts.size >= 5) break
    }
    return [...facts.values()]
}

// Use a closed vocabulary so a summary never preserves the substance of a
// deleted preference, a raw device identifier or a previous instruction.
const topics = [
    [/湿度|除湿|加湿/, '湿度'], [/饮水|喝.{0,12}水|水温|水量/, '饮水'],
    [/扫地|清扫|拖地/, '地面清洁'], [/照明|灯|亮度/, '照明'],
    [/空调|室温/, '室温'], [/睡眠|睡觉|作息/, '作息'],
    [/定时|计划|提醒/, '定时任务'], [/场景|自动化/, '家庭自动化'],
    [/告警|巡检|全屋|概况/, '家庭概况'], [/故障|排查|离线|重启|异常|不可用/, '设备排障'],
    [/天气|下雨|下雪|气温|降温|降水|带伞/, '天气'],
    [/现在几点|几点了|今天几号|星期几|今天周几/, '日期和时间'],
    [/记忆|记住我|历史记录|聊天记录|上次聊/, '对话记忆'],
]

export function conversationTopics(turns) {
    const subjects = new Set()
    for (const { role, content, tools } of turns) {
        if (role === 'user' && typeof content === 'string' && !isSensitiveMemory(content) &&
            !declinesMemory(content) && !forgetRequest(content)) {
            const room = content.match(roomPattern)?.[0] || ''
            for (const [pattern, name] of topics) if (pattern.test(content)) subjects.add(room + name)
            if (devicePattern.test(content)) subjects.add(room + content.match(devicePattern)[0])
        }
        if (role === 'assistant' && Array.isArray(tools) && tools.includes('diagnose_home_device')) subjects.add('设备排障')
    }
    return [...subjects]
}

export function summarizeTurns(turns) {
    const subjects = conversationTopics(turns)
    return subjects.length ? '讨论过' + subjects.slice(-10).join('、') + '。' : ''
}
