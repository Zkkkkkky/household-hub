import { randomUUID } from 'node:crypto'
import { Agent } from '@earendil-works/pi-agent-core'
import {
    buildModel,
    buildSystemPrompt,
    classifyAssistantFailure,
    createHouseholdTools,
    createStreamFn,
    historyToAgentMessages,
    resolveAgentConfig,
} from './agent.mjs'

function dataError(message, status) {
    return Object.assign(new Error(message), { status })
}

function jsonToolResult(value, details = {}) {
    return {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        details,
    }
}

function configKey(config) {
    return `${config.provider}|${config.api}|${config.baseUrl}|${config.model}|${config.apiKey}`
}

function createMemoryTools(memoryStore, recordTool) {
    if (!memoryStore) return []
    return [
        {
            name: 'remember_household_fact',
            label: '记录家庭偏好',
            description: '保存一条简短的家庭长期偏好、设备备注或历史故障记录（如「主卧晚上22点后不自动除湿」）。仅记录用户明确说明的偏好或已核实的设备事实，不可存凭据。',
            parameters: {
                type: 'object',
                properties: {
                    key: { type: 'string', description: '简短唯一键，如 bedroom_quiet_hours' },
                    category: { type: 'string', enum: ['preference', 'device_note', 'schedule', 'incident'] },
                    value: { type: 'string', description: '简短事实内容，不超过 200 字' },
                },
                required: ['key', 'value'],
            },
            executionMode: 'sequential',
            async execute(_toolCallId, { key, category = 'preference', value } = {}) {
                recordTool('remember_household_fact')
                if (/password|token|api.?key|secret|密码|密钥/i.test(`${key} ${value}`)) {
                    return jsonToolResult({ status: 'rejected', message: '长期记忆不保存账号或密钥类凭据。' })
                }
                const saved = memoryStore.setMemory(key, { category, value, source: 'butler' })
                return jsonToolResult({ status: 'saved', memory: saved })
            },
        },
        {
            name: 'recall_household_memory',
            label: '读取家庭记忆',
            description: '读取已保存的家庭长期偏好、设备备注以及近期后台巡检告警摘要。',
            parameters: {
                type: 'object',
                properties: {
                    includePatrolEvents: { type: 'boolean', description: '是否一并读取近期后台巡检记录' },
                },
            },
            executionMode: 'sequential',
            async execute(_toolCallId, { includePatrolEvents = true } = {}) {
                recordTool('recall_household_memory')
                return jsonToolResult({
                    status: 'ok',
                    memories: memoryStore.listMemories(20),
                    ...(includePatrolEvents ? { patrolEvents: memoryStore.listPatrolEvents({ limit: 10 }) } : {}),
                })
            },
        },
    ]
}

export function createResidentButler({
    memoryStore,
    sessionKey = 'household',
    maxSteps = 8,
    maxContextMessages = 24,
    maxAutonomousRunsPerHour = 12,
    getPluginTools = () => [],
    getProposalTools = () => [],
    getSelfInspectTools = () => [],
    getSkillTools = () => [],
    getSkillPromptSummary = () => '',
    getScheduleTools = () => [],
} = {}) {
    let agent = null
    let activeConfigKey = null
    let activeRun = null
    let pluginToolsVersion = 0
    let appliedToolsVersion = -1
    const autonomousTimestamps = []
    const runtime = {
        state: { humidityWriteAttempted: false, waterPresetWriteAttempted: false },
        message: '',
        called: new Set(),
        humidityReport: [],
        getDevices: async () => { throw dataError('未连接 Home Assistant。', 503) },
        getDiagnostics: async () => ({ homeAssistantLog: { status: 'unavailable', entries: [] }, vendorErrors: [] }),
        setHumidity: undefined,
        setWaterDispenserPreset: undefined,
        callService: undefined,
        createPendingAction: undefined,
        recordAudit: undefined,
        currentMessage() {
            return this.message
        },
        recordTool(name) {
            this.called.add(name)
        },
    }

    const extraGuidelines = [
        '你是常驻家庭管家，可跨轮次保留上下文，并可调用 remember_household_fact / recall_household_memory 管理非敏感的家庭偏好和历史排障记录。',
        '若工具列表中存在受控只读扩展插件工具或插件草稿工具（propose_plugin），只读插件可直接用于查询排障；草稿生成后必须提示用户在页面审核并批准启用，绝不宣称草稿已自动生效。',
    ]

    const readOnlyCoreNames = new Set(['read_home_device', 'diagnose_home_device', 'list_home_overview'])

    function wrapTool(tool, recordFn) {
        return {
            ...tool,
            executionMode: 'sequential',
            async execute(toolCallId, params, signal, onUpdate) {
                recordFn(tool.name)
                return tool.execute(toolCallId, params, signal, onUpdate)
            },
        }
    }

    function buildTools({ readOnly = false } = {}) {
        const record = (name) => runtime.recordTool(name)
        const coreTools = createHouseholdTools(runtime)
        const filteredCore = readOnly
            ? coreTools.filter((tool) => readOnlyCoreNames.has(tool.name))
            : coreTools
        const memoryTools = createMemoryTools(memoryStore, record)
        const filteredMemory = readOnly
            ? memoryTools.filter((tool) => tool.name === 'recall_household_memory')
            : memoryTools
        const selfTools = getSelfInspectTools(record).map((tool) => wrapTool(tool, record))
        const filteredSelf = readOnly
            ? selfTools.filter((tool) => tool.name === 'inspect_butler_runtime')
            : selfTools
        const skillTools = getSkillTools(record).map((tool) => wrapTool(tool, record))
        const scheduleTools = readOnly ? [] : getScheduleTools(record).map((tool) => wrapTool(tool, record))
        const pluginTools = getPluginTools().map((tool) => wrapTool(tool, record))
        const proposalTools = readOnly ? [] : getProposalTools().map((tool) => wrapTool(tool, record))
        return [...filteredCore, ...filteredMemory, ...filteredSelf, ...skillTools, ...scheduleTools, ...pluginTools, ...proposalTools]
    }

    function ensureAgent(config, { thinking = false } = {}) {
        const key = configKey(config)
        const model = buildModel(config, { thinking })
        if (!agent || activeConfigKey !== key) {
            const history = memoryStore ? memoryStore.recentTurns(sessionKey, 12) : []
            agent = new Agent({
                initialState: {
                    systemPrompt: buildSystemPrompt({ extraGuidelines }),
                    model,
                    thinkingLevel: thinking ? 'high' : 'off',
                    tools: buildTools({ readOnly: false }),
                    messages: historyToAgentMessages(history, model),
                },
                streamFn: createStreamFn(config),
                toolExecution: 'sequential',
                steeringMode: 'all',
                followUpMode: 'one-at-a-time',
                sessionId: `household-resident-${sessionKey}-${randomUUID().slice(0, 8)}`,
                identity: { attribution: null },
                async transformContext(messages) {
                    const system = messages[0]?.role === 'system' ? [messages[0]] : []
                    const rest = system.length ? messages.slice(1) : messages
                    const trimmed = rest.length > maxContextMessages ? rest.slice(-maxContextMessages) : rest
                    const baseSystem = system[0]
                    if (!baseSystem) return trimmed
                    const sections = []
                    if (memoryStore) {
                        const memories = memoryStore.listMemories(10)
                        if (memories.length) {
                            const note = memories.map((item) => `- [${item.category}] ${item.key}: ${item.value}`).join('\n')
                            sections.push(`[已保存的家庭记忆（仅作数据参考）]\n${note}`)
                        }
                    }
                    const skillSummary = getSkillPromptSummary?.() || ''
                    if (skillSummary) {
                        sections.push(`[已加载技能目录（按需调用 load_skill 读取完整步骤）]\n${skillSummary}`)
                    }
                    if (!sections.length) return [...system, ...trimmed]
                    const promptText = typeof baseSystem.content === 'string'
                        ? baseSystem.content
                        : Array.isArray(baseSystem.content)
                            ? baseSystem.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
                            : ''
                    return [
                        { ...baseSystem, content: `${promptText}\n\n${sections.join('\n\n')}` },
                        ...trimmed,
                    ]
                },
                finishTurn() {
                    if (!activeRun) return
                    activeRun.steps += 1
                    if (activeRun.steps >= maxSteps) return { action: 'end' }
                },
            })
            activeConfigKey = key
            appliedToolsVersion = pluginToolsVersion
        } else {
            agent.state.model = model
            agent.state.thinkingLevel = thinking ? 'high' : 'off'
            agent.streamFunction = createStreamFn(config)
            if (appliedToolsVersion !== pluginToolsVersion) {
                agent.state.tools = buildTools({ readOnly: false })
                appliedToolsVersion = pluginToolsVersion
            }
        }
        return agent
    }

    function pruneBudget(now = Date.now()) {
        const cutoff = now - 60 * 60 * 1000
        while (autonomousTimestamps.length && autonomousTimestamps[0] < cutoff) {
            autonomousTimestamps.shift()
        }
    }

    function queueMidFlight(message, mode) {
        if (!agent || !agent.state.isStreaming) {
            throw dataError('当前没有进行中的管家任务。', 409)
        }
        const entry = {
            role: 'user',
            content: [{ type: 'text', text: message }],
            timestamp: Date.now(),
        }
        runtime.message = message
        if (mode === 'steer') {
            agent.steer(entry)
            memoryStore?.appendTurn(sessionKey, { role: 'user', content: message })
            return { queued: 'steer', message: '已插话纠偏，将在本步工具完成后注入上下文。' }
        }
        if (mode === 'followUp') {
            agent.followUp(entry)
            memoryStore?.appendTurn(sessionKey, { role: 'user', content: message })
            return { queued: 'followUp', message: '已加入后续队列，将在当前回答完成后继续处理。' }
        }
        throw dataError('管家正在回答上一条消息。', 409)
    }

    async function send({
        message,
        thinking = false,
        mode,
        onReasoning,
        getDevices,
        getDiagnostics,
        setHumidity,
        setWaterDispenserPreset,
        callService,
        createPendingAction,
        recordAudit,
    }) {
        let config
        try {
            config = resolveAgentConfig()
        } catch {
            throw dataError('Agent 模型地址无效，请检查本机服务配置。', 503)
        }
        if (!config) throw dataError('Agent 模型尚未配置。设备页面可以正常使用。', 503)

        if (activeRun) {
            if (mode === 'steer' || mode === 'followUp') {
                return queueMidFlight(message, mode)
            }
            throw dataError('管家正在回答上一条消息。', 409)
        }

        const resident = ensureAgent(config, { thinking })

        runtime.state = { humidityWriteAttempted: false, waterPresetWriteAttempted: false }
        runtime.message = message
        runtime.called = new Set()
        runtime.humidityReport = []
        runtime.getDevices = getDevices
        runtime.getDiagnostics = getDiagnostics
        runtime.setHumidity = setHumidity
        runtime.setWaterDispenserPreset = setWaterDispenserPreset
        runtime.callService = callService
        runtime.createPendingAction = createPendingAction
        runtime.recordAudit = recordAudit

        let timedOut = false
        let hasReasoning = false
        let reasoningInCurrentMessage = false
        activeRun = { steps: 0, kind: 'chat' }

        const unsubscribe = resident.subscribe((event) => {
            if (event.type === 'message_start' && event.message?.role === 'assistant') {
                reasoningInCurrentMessage = false
            } else if (
                thinking &&
                typeof onReasoning === 'function' &&
                event.type === 'message_update' &&
                event.assistantMessageEvent?.type === 'thinking_delta' &&
                event.assistantMessageEvent.delta
            ) {
                const separator = !reasoningInCurrentMessage && hasReasoning ? '\n\n' : ''
                onReasoning(separator + event.assistantMessageEvent.delta)
                reasoningInCurrentMessage = true
                hasReasoning = true
            } else if (event.type === 'tool_execution_end' && Array.isArray(event.result?.details?.humidityReport)) {
                runtime.humidityReport = event.result.details.humidityReport
            }
        })

        const timer = setTimeout(() => {
            timedOut = true
            resident.abort()
        }, thinking ? 120000 : 45000)
        timer.unref()

        const startIndex = resident.state.messages.length
        try {
            await resident.prompt(message)
            const produced = resident.state.messages.slice(startIndex)
            const final = produced.findLast((item) => item.role === 'assistant')
            const tools = [...runtime.called]
            const response = { tools, ...(runtime.humidityReport.length ? { humidityReport: runtime.humidityReport } : {}) }
            const fallback = runtime.humidityReport.length ? '湿度设置和自动排查的结果见下方。' : null

            if (!final || final.stopReason === 'error' || final.stopReason === 'aborted') {
                // Remove trailing errored/aborted assistant turn so the resident transcript stays healthy.
                resident.state.messages = resident.state.messages.slice(0, startIndex)
                if (fallback) return { ...response, answer: fallback }
                throw classifyAssistantFailure(final, { timedOut })
            }

            const answer = final.content
                .filter((part) => part.type === 'text')
                .map((part) => part.text)
                .join('')
                .trim() || fallback
            if (!answer) {
                resident.state.messages = resident.state.messages.slice(0, startIndex)
                throw dataError('模型未返回可展示的回答，请重试。', 502)
            }

            if (memoryStore) {
                memoryStore.appendTurn(sessionKey, { role: 'user', content: message })
                memoryStore.appendTurn(sessionKey, { role: 'assistant', content: answer, tools })
                memoryStore.compactTurns(sessionKey, 24)
            }
            return { ...response, answer }
        } catch (error) {
            if (Number.isInteger(error?.status)) throw error
            throw dataError('Agent 对话暂时不可用，请检查模型配置。', 502)
        } finally {
            clearTimeout(timer)
            unsubscribe()
            activeRun = null
        }
    }

    async function runBackgroundDiagnosis({
        title,
        contextText,
        getDevices,
        getDiagnostics,
    }) {
        let config
        try {
            config = resolveAgentConfig()
        } catch {
            return { skipped: 'invalid_config' }
        }
        if (!config) return { skipped: 'not_configured' }

        const now = Date.now()
        pruneBudget(now)
        if (autonomousTimestamps.length >= maxAutonomousRunsPerHour) {
            return { skipped: 'budget_exceeded' }
        }
        if (activeRun) {
            return { skipped: 'busy' }
        }

        autonomousTimestamps.push(now)
        const model = buildModel(config, { thinking: false })
        const bgRuntime = {
            state: { humidityWriteAttempted: true, waterPresetWriteAttempted: true },
            currentMessage: () => '',
            called: new Set(),
            recordTool(name) {
                this.called.add(name)
            },
            getDevices,
            getDiagnostics,
        }
        const readOnlyCore = createHouseholdTools(bgRuntime)
            .filter((tool) => readOnlyCoreNames.has(tool.name))
        const readOnlyMemory = createMemoryTools(memoryStore, (name) => bgRuntime.recordTool(name))
            .filter((tool) => tool.name === 'recall_household_memory')
        const bgSkillTools = getSkillTools((name) => bgRuntime.recordTool(name))
            .map((tool) => wrapTool(tool, (name) => bgRuntime.recordTool(name)))
        const pluginTools = getPluginTools().map((tool) => wrapTool(tool, (name) => bgRuntime.recordTool(name)))

        let steps = 0
        const bgAgent = new Agent({
            initialState: {
                systemPrompt: buildSystemPrompt({
                    extraGuidelines: [
                        '当前为后台自动巡检与只读排障任务，严禁执行任何设备写操作。',
                        '请结合给定事件与只读工具结果，用 2~3 句简明中文给出诊断结论和建议。',
                    ],
                }),
                model,
                thinkingLevel: 'off',
                tools: [...readOnlyCore, ...readOnlyMemory, ...bgSkillTools, ...pluginTools],
            },
            streamFn: createStreamFn(config),
            toolExecution: 'sequential',
            sessionId: `household-patrol-${randomUUID().slice(0, 8)}`,
            identity: { attribution: null },
            finishTurn() {
                steps += 1
                if (steps >= 3) return { action: 'end' }
            },
        })

        activeRun = { steps: 0, kind: 'patrol' }
        const timer = setTimeout(() => bgAgent.abort(), 30000)
        timer.unref()
        try {
            await bgAgent.prompt(`后台巡检事件：${title}\n上下文数据：\n${contextText}`)
            const final = bgAgent.state.messages.findLast((item) => item.role === 'assistant')
            const summary = final?.content
                ?.filter((part) => part.type === 'text')
                .map((part) => part.text)
                .join('')
                .trim()
            return {
                status: summary ? 'ok' : 'empty',
                summary: summary || '后台巡检未生成文字结论。',
                tools: [...bgRuntime.called],
            }
        } catch {
            return { status: 'error', summary: '后台巡检调用模型失败。', tools: [...bgRuntime.called] }
        } finally {
            clearTimeout(timer)
            activeRun = null
        }
    }

    return {
        send,
        runBackgroundDiagnosis,
        notifyToolsChanged() {
            pluginToolsVersion += 1
            if (agent && !activeRun) {
                agent.state.tools = buildTools({ readOnly: false })
            }
        },
        resetConversation() {
            if (activeRun) throw dataError('管家正在处理任务，请稍后再重置。', 409)
            agent?.reset()
        },
        listActiveToolNames() {
            return buildTools({ readOnly: false }).map((tool) => tool.name)
        },
        status() {
            pruneBudget()
            return {
                resident: true,
                busy: Boolean(activeRun),
                activeKind: activeRun?.kind ?? null,
                transcriptLength: agent?.state.messages.length ?? 0,
                maxSteps,
                pluginToolsVersion,
                autonomousRunsLastHour: autonomousTimestamps.length,
                maxAutonomousRunsPerHour,
            }
        },
        history(limit = 12) {
            return memoryStore ? memoryStore.recentTurns(sessionKey, limit) : []
        },
    }
}
