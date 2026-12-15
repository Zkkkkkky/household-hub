const maxExpressionLength = 160

function currentTime(timezone = 'Asia/Shanghai') {
    const invalid = { status: 'invalid_timezone', message: '请指定有效的 IANA 时区，例如 Asia/Shanghai。' }
    if (typeof timezone !== 'string' || timezone.length > 64) return invalid
    const timeZone = timezone.trim()
    const now = new Date()
    try {
        const clock = new Intl.DateTimeFormat('zh-CN', {
            timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
            hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
        })
        const parts = Object.fromEntries(clock.formatToParts(now).map(({ type, value }) => [type, value]))
        const lunar = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { timeZone, dateStyle: 'long' })
        return {
            status: 'ok',
            timezone: clock.resolvedOptions().timeZone,
            date: `${parts.year}-${parts.month}-${parts.day}`,
            time: `${parts.hour}:${parts.minute}:${parts.second}`,
            weekday: parts.weekday,
            ...(lunar.resolvedOptions().calendar === 'chinese' && { lunarDate: lunar.format(now) }),
        }
    } catch {
        return invalid
    }
}

// Keep exact fractions until presentation, including calculations such as (1 / 3) * 3.
function calculate(expression) {
    if (typeof expression !== 'string' || expression.length > maxExpressionLength) {
        throw new Error(`请输入不超过 ${maxExpressionLength} 个字符的算式。`)
    }
    const tokens = expression.replaceAll('×', '*').replaceAll('÷', '/').replaceAll('−', '-')
        .replace(/[（）＋－．／０-９＊]/gu, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
        .match(/\d+(?:\.\d+)?|\.\d+|\S/gu) ?? []
    let index = 0
    const invalid = new Error('算式有误，请使用数字、小数点、四则运算符和括号。')

    function factor() {
        let sign = 1n
        if (tokens[index] === '-' || tokens[index] === '+') sign = tokens[index++] === '-' ? -1n : 1n
        const token = tokens[index++]
        if (token === '(') {
            const [n, d] = sum()
            if (tokens[index++] !== ')') throw invalid
            return [sign * n, d]
        }
        if (!token || !/\d/u.test(token)) throw invalid
        const [whole, fraction = ''] = token.split('.')
        return [sign * BigInt(whole + fraction), 10n ** BigInt(fraction.length)]
    }

    function product() {
        let [n, d] = factor()
        while (tokens[index] === '*' || tokens[index] === '/') {
            const op = tokens[index++]
            const [a, b] = factor()
            if (op === '/' && a === 0n) throw new Error('除数不能为零。')
            n *= op === '*' ? a : b
            d *= op === '*' ? b : a
        }
        return [n, d]
    }

    function sum() {
        let [n, d] = product()
        while (tokens[index] === '+' || tokens[index] === '-') {
            const op = tokens[index++]
            const [a, b] = product()
            n = n * b + (op === '+' ? a : -a) * d
            d *= b
        }
        return [n, d]
    }

    const [numerator, denominator] = sum()
    if (index !== tokens.length) throw invalid
    const n = numerator < 0n ? -numerator : numerator
    const d = denominator < 0n ? -denominator : denominator
    const sign = numerator * denominator < 0n ? '-' : ''
    // Keep additional places for small values so a nonzero result never rounds to zero.
    const places = 12 + Math.max(0, String(d).length - String(n).length)
    const scaled = n * 10n ** BigInt(places)
    const digits = String((scaled + d / 2n) / d).padStart(places + 1, '0')
    const fraction = digits.slice(-places).replace(/0+$/u, '')
    const result = sign + digits.slice(0, -places) + (fraction ? '.' + fraction : '')
    return { status: 'ok', result, approximate: scaled % d !== 0n }
}

function jsonResult(value) {
    return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} }
}

export function createLocalUtilityTools(runtime) {
    return [
        {
            name: 'get_current_time',
            label: '日期与时间',
            description: '查询当前日期、时间、星期和农历。默认使用北京时间，也可查其他时区。',
            parameters: {
                type: 'object',
                properties: { timezone: { type: 'string', description: 'IANA 时区，如 America/New_York' } },
            },
            executionMode: 'sequential',
            async execute(_id, args) {
                runtime.recordTool('get_current_time')
                return jsonResult(currentTime(args?.timezone))
            },
        },
        {
            name: 'calculate',
            label: '四则运算',
            description: '计算四则运算。approximate 为 true 时结果经过四舍五入，回答时说明是约数。',
            parameters: {
                type: 'object',
                properties: {
                    expression: { type: 'string', maxLength: maxExpressionLength, description: '只写数字、小数点、正负号、括号和 + - * / × ÷，例如 (15.5 + 8) / 2' },
                },
                required: ['expression'],
            },
            executionMode: 'sequential',
            async execute(_id, args) {
                runtime.recordTool('calculate')
                try {
                    return jsonResult(calculate(args?.expression))
                } catch (error) {
                    return jsonResult({ status: 'invalid_expression', message: error.message })
                }
            },
        },
    ]
}
