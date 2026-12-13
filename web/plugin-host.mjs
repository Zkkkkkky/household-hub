import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const defaultPluginsRoot = fileURLToPath(new URL('../runtime/plugins', import.meta.url))
const validPluginId = /^[a-z][a-z0-9_-]{1,47}$/
const validToolName = /^ext_[a-z0-9_]{2,48}$/
const allowedKinds = new Set(['diagnostic', 'watcher', 'tool'])
const allowedCapabilities = new Set(['read_devices', 'read_diagnostics', 'read_memory', 'emit_alert'])
const maxCodeBytes = 16_384
const defaultMaxConsecutiveErrors = 3
const defaultExecutionTimeoutMs = 8000

const forbiddenPatterns = [
    { pattern: /\bfrom\s+['"](?:node:)?(?:child_process|fs|fs\/promises|net|http|https|http2|dgram|tls|dns|worker_threads|vm|os|module|sqlite|cluster|inspector|v8)['"]/i, reason: '插件禁止导入受限 Node 内置模块。' },
    { pattern: /\brequire\s*\(/, reason: '插件禁止使用 require()。' },
    { pattern: /\bimport\s*\(/, reason: '插件禁止使用动态 import()。' },
    { pattern: /\bprocess\s*\.\s*(?:env|exit|kill|binding|dlopen|mainModule)\b/, reason: '插件禁止访问 process 敏感属性。' },
    { pattern: /\b(?:eval|Function)\s*\(/, reason: '插件禁止使用 eval 或 Function 构造器。' },
    { pattern: /\b(?:fetch|WebSocket)\s*\(/, reason: '插件禁止直接发起网络请求，请通过内核注入的只读能力接口。' },
    { pattern: /\bnew\s+WebSocket\b/, reason: '插件禁止直接建立 WebSocket 连接。' },
    { pattern: /__proto__|constructor\s*\[\s*['"]constructor['"]\s*\]/, reason: '插件禁止原型链逃逸写法。' },
    { pattern: /\bfrom\s+['"]\.\./, reason: '插件禁止引用插件目录之外的相对路径。' },
]

export function validatePluginManifest(manifest) {
    if (!manifest || typeof manifest !== 'object') {
        throw new Error('插件清单必须是 JSON 对象。')
    }
    const { id, name, kind, description, version = '1.0.0', toolName, parameters, capabilities = [] } = manifest
    if (typeof id !== 'string' || !validPluginId.test(id)) {
        throw new Error('插件 id 必须以小写字母开头，由 2 到 48 位小写字母、数字、下划线或连字符组成。')
    }
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) {
        throw new Error('插件名称必填且不超过 60 字。')
    }
    if (!allowedKinds.has(kind)) {
        throw new Error('插件类型仅支持 diagnostic、watcher 或 tool。')
    }
    if (typeof description !== 'string' || !description.trim() || description.trim().length > 240) {
        throw new Error('插件描述必填且不超过 240 字。')
    }
    if (typeof version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.]+)?$/i.test(version)) {
        throw new Error('插件版本需符合语义化版本号，例如 1.0.0。')
    }
    if (kind === 'tool' || kind === 'diagnostic') {
        if (typeof toolName !== 'string' || !validToolName.test(toolName)) {
            throw new Error('tool 或 diagnostic 插件必须声明以 ext_ 开头的合法 toolName。')
        }
    }
    if (parameters !== undefined && (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters))) {
        throw new Error('工具 parameters 必须是合法的 JSON Schema 对象。')
    }
    if (!Array.isArray(capabilities) || capabilities.some((cap) => !allowedCapabilities.has(cap))) {
        throw new Error('插件声明了未授权的能力。仅支持 read_devices、read_diagnostics、read_memory、emit_alert。')
    }

    return {
        id,
        name: name.trim(),
        kind,
        description: description.trim(),
        version,
        ...(toolName ? { toolName } : {}),
        ...(parameters ? { parameters } : {}),
        capabilities: [...new Set(capabilities)],
    }
}

export function validatePluginSource(code) {
    if (typeof code !== 'string' || !code.trim()) {
        throw new Error('插件代码不能为空。')
    }
    if (Buffer.byteLength(code, 'utf8') > maxCodeBytes) {
        throw new Error(`插件代码超过 ${maxCodeBytes} 字节上限。`)
    }
    for (const { pattern, reason } of forbiddenPatterns) {
        if (pattern.test(code)) {
            throw new Error(reason)
        }
    }
    return true
}

async function pathExists(target) {
    try {
        await stat(target)
        return true
    } catch {
        return false
    }
}

async function runIsolatedCheck(pluginDir, hasTestFile) {
    const entryFile = join(pluginDir, 'index.mjs')
    const env = { PATH: process.env.PATH ?? '' }
    try {
        await execFileAsync(process.execPath, ['--check', entryFile], { timeout: 5000, env })
    } catch (error) {
        return { passed: false, output: `语法检查未通过：${error.stderr || error.message}`.slice(0, 600) }
    }
    if (!hasTestFile) {
        return { passed: true, output: '语法检查与静态安全扫描已通过。' }
    }
    const testFile = join(pluginDir, 'plugin.test.mjs')
    try {
        const { stdout } = await execFileAsync(process.execPath, ['--test', testFile], { timeout: 8000, env })
        return { passed: true, output: (stdout || '插件单元测试已通过。').slice(0, 600) }
    } catch (error) {
        return { passed: false, output: `插件测试未通过：${error.stderr || error.stdout || error.message}`.slice(0, 600) }
    }
}

async function withTimeout(promise, ms, label) {
    let timer
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} 执行超时`)), ms)
                timer.unref()
            }),
        ])
    } finally {
        clearTimeout(timer)
    }
}

export function createPluginHost({
    rootDir = process.env.HOUSEHOLD_PLUGINS_DIR?.trim() || defaultPluginsRoot,
    capabilitiesProvider,
    onToolsChanged,
    onCircuitBreak,
    maxConsecutiveErrors = defaultMaxConsecutiveErrors,
    executionTimeoutMs = defaultExecutionTimeoutMs,
} = {}) {
    const dirs = {
        drafts: join(rootDir, 'drafts'),
        enabled: join(rootDir, 'enabled'),
        disabled: join(rootDir, 'disabled'),
    }
    const loaded = new Map()
    let loadSeq = 0

    async function ensureDirs() {
        await Promise.all(Object.values(dirs).map((dir) => mkdir(dir, { recursive: true })))
    }

    function buildCapabilityContext(manifest, signal) {
        const caps = new Set(manifest.capabilities)
        const base = typeof capabilitiesProvider === 'function' ? capabilitiesProvider() : {}
        const ctx = { signal }
        if (caps.has('read_devices')) {
            ctx.readDevices = () => base.readDevices?.({ signal }) ?? Promise.resolve({ updatedAt: new Date().toISOString(), devices: [] })
        }
        if (caps.has('read_diagnostics')) {
            ctx.readDiagnostics = (device) => base.readDiagnostics?.(device, { signal }) ?? Promise.resolve({ homeAssistantLog: { status: 'unavailable', entries: [] }, vendorErrors: [] })
        }
        if (caps.has('read_memory')) {
            ctx.readMemory = () => base.readMemory?.() ?? []
        }
        if (caps.has('emit_alert')) {
            ctx.emitAlert = ({ severity = 'info', title, summary, evidence = null } = {}) => (
                base.emitAlert?.({
                    source: `plugin:${manifest.id}`,
                    alertKey: `plugin:${manifest.id}:${title}`,
                    severity,
                    title: String(title || manifest.name).slice(0, 120),
                    summary: String(summary || title || manifest.name).slice(0, 1000),
                    evidence,
                }) ?? Promise.resolve(null)
            )
        }
        return Object.freeze(ctx)
    }

    async function readPluginRecord(bucket, id) {
        const dir = join(dirs[bucket], id)
        const manifestRaw = await readFile(join(dir, 'plugin.json'), 'utf8')
        const manifest = validatePluginManifest(JSON.parse(manifestRaw))
        const code = await readFile(join(dir, 'index.mjs'), 'utf8')
        let meta = {}
        try {
            meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'))
        } catch {
            // Optional metadata
        }
        const active = loaded.get(id)
        return {
            ...manifest,
            status: bucket === 'drafts' ? 'draft' : bucket === 'enabled' ? 'enabled' : 'disabled',
            code,
            meta,
            consecutiveErrors: active?.consecutiveErrors ?? 0,
            loaded: Boolean(active),
        }
    }

    async function unloadOne(id) {
        const active = loaded.get(id)
        if (!active) return
        loaded.delete(id)
        active.abortController.abort()
        try {
            await active.instance?.dispose?.()
        } catch {
            // Ignore plugin cleanup failure during unload.
        }
    }

    async function tripCircuitBreaker(id, reason) {
        await unloadOne(id)
        const src = join(dirs.enabled, id)
        const dst = join(dirs.disabled, id)
        if (await pathExists(src)) {
            await rm(dst, { recursive: true, force: true })
            await rename(src, dst)
            await writeFile(join(dst, 'meta.json'), JSON.stringify({
                disabledReason: reason,
                disabledAt: new Date().toISOString(),
            }, null, 2))
        }
        onToolsChanged?.()
        await onCircuitBreak?.({ id, reason })
    }

    async function recordPluginFailure(entry, error) {
        entry.consecutiveErrors += 1
        entry.lastError = error?.message || String(error)
        if (entry.consecutiveErrors >= maxConsecutiveErrors) {
            await tripCircuitBreaker(entry.manifest.id, `连续失败 ${entry.consecutiveErrors} 次：${entry.lastError}`)
        }
    }

    async function loadEnabledPlugin(id) {
        await unloadOne(id)
        const dir = join(dirs.enabled, id)
        const manifest = validatePluginManifest(JSON.parse(await readFile(join(dir, 'plugin.json'), 'utf8')))
        const code = await readFile(join(dir, 'index.mjs'), 'utf8')
        validatePluginSource(code)

        const abortController = new AbortController()
        const ctx = buildCapabilityContext(manifest, abortController.signal)
        loadSeq += 1
        const moduleUrl = `${pathToFileURL(join(dir, 'index.mjs')).href}?v=${loadSeq}`
        const mod = await import(moduleUrl)
        const exported = mod.default ?? mod.createPlugin ?? mod
        const instance = typeof exported === 'function'
            ? await withTimeout(Promise.resolve(exported(ctx)), executionTimeoutMs, manifest.id)
            : exported
        if (!instance || typeof instance !== 'object') {
            abortController.abort()
            throw new Error(`插件 ${id} 必须导出对象或工厂函数。`)
        }

        const entry = {
            manifest,
            abortController,
            ctx,
            instance,
            consecutiveErrors: 0,
            lastError: null,
        }
        loaded.set(id, entry)
        return entry
    }

    async function loadAllEnabled() {
        await ensureDirs()
        const names = await readdir(dirs.enabled).catch(() => [])
        const failures = []
        for (const name of names) {
            if (!validPluginId.test(name)) continue
            try {
                await loadEnabledPlugin(name)
            } catch (error) {
                failures.push({ id: name, error: error.message })
                await tripCircuitBreaker(name, `启动加载失败：${error.message}`)
            }
        }
        onToolsChanged?.()
        return { loaded: [...loaded.keys()], failures }
    }

    async function listPlugins() {
        await ensureDirs()
        const items = []
        for (const bucket of ['drafts', 'enabled', 'disabled']) {
            const names = await readdir(dirs[bucket]).catch(() => [])
            for (const name of names) {
                if (!validPluginId.test(name)) continue
                try {
                    items.push(await readPluginRecord(bucket, name))
                } catch {
                    // Skip corrupt directories rather than crashing the dashboard.
                }
            }
        }
        return items.sort((a, b) => a.status.localeCompare(b.status) || a.id.localeCompare(b.id))
    }

    async function proposeDraft({ id, name, kind, description, version = '1.0.0', toolName, parameters, capabilities = [], code, testCode }) {
        await ensureDirs()
        const manifest = validatePluginManifest({ id, name, kind, description, version, toolName, parameters, capabilities })
        validatePluginSource(code)
        if (testCode !== undefined && testCode !== '') validatePluginSource(testCode)

        const draftDir = join(dirs.drafts, manifest.id)
        await rm(draftDir, { recursive: true, force: true })
        await mkdir(draftDir, { recursive: true })
        await writeFile(join(draftDir, 'plugin.json'), JSON.stringify(manifest, null, 2))
        await writeFile(join(draftDir, 'index.mjs'), code)
        const hasTest = typeof testCode === 'string' && testCode.trim().length > 0
        if (hasTest) {
            await writeFile(join(draftDir, 'plugin.test.mjs'), testCode)
        }
        const check = await runIsolatedCheck(draftDir, hasTest)
        await writeFile(join(draftDir, 'meta.json'), JSON.stringify({
            createdAt: new Date().toISOString(),
            checkPassed: check.passed,
            checkOutput: check.output,
        }, null, 2))
        const record = await readPluginRecord('drafts', manifest.id)
        return {
            status: check.passed ? 'draft_ready' : 'check_failed',
            plugin: record,
            checkPassed: check.passed,
            checkOutput: check.output,
        }
    }

    async function approveDraft(id) {
        if (!validPluginId.test(id)) throw new Error('无效的插件 ID。')
        await ensureDirs()
        const src = join(dirs.drafts, id)
        if (!(await pathExists(src))) throw new Error('未找到对应的插件草稿。')
        const manifest = validatePluginManifest(JSON.parse(await readFile(join(src, 'plugin.json'), 'utf8')))
        const code = await readFile(join(src, 'index.mjs'), 'utf8')
        validatePluginSource(code)
        const hasTest = await pathExists(join(src, 'plugin.test.mjs'))
        const check = await runIsolatedCheck(src, hasTest)
        if (!check.passed) throw new Error(check.output)

        const dst = join(dirs.enabled, manifest.id)
        await unloadOne(manifest.id)
        await rm(dst, { recursive: true, force: true })
        await rename(src, dst)
        await writeFile(join(dst, 'meta.json'), JSON.stringify({
            approvedAt: new Date().toISOString(),
            checkPassed: true,
        }, null, 2))
        await loadEnabledPlugin(manifest.id)
        onToolsChanged?.()
        return readPluginRecord('enabled', manifest.id)
    }

    async function disablePlugin(id) {
        if (!validPluginId.test(id)) throw new Error('无效的插件 ID。')
        await ensureDirs()
        await unloadOne(id)
        const src = join(dirs.enabled, id)
        if (!(await pathExists(src))) throw new Error('未找到已启用的插件。')
        const dst = join(dirs.disabled, id)
        await rm(dst, { recursive: true, force: true })
        await rename(src, dst)
        await writeFile(join(dst, 'meta.json'), JSON.stringify({
            disabledReason: '手动停用',
            disabledAt: new Date().toISOString(),
        }, null, 2))
        onToolsChanged?.()
        return readPluginRecord('disabled', id)
    }

    async function enablePlugin(id) {
        if (!validPluginId.test(id)) throw new Error('无效的插件 ID。')
        await ensureDirs()
        const src = join(dirs.disabled, id)
        if (!(await pathExists(src))) throw new Error('未找到已停用的插件。')
        const code = await readFile(join(src, 'index.mjs'), 'utf8')
        validatePluginSource(code)
        const dst = join(dirs.enabled, id)
        await rm(dst, { recursive: true, force: true })
        await rename(src, dst)
        await loadEnabledPlugin(id)
        onToolsChanged?.()
        return readPluginRecord('enabled', id)
    }

    async function deletePlugin(id) {
        if (!validPluginId.test(id)) throw new Error('无效的插件 ID。')
        await ensureDirs()
        await unloadOne(id)
        let removed = false
        for (const bucket of ['drafts', 'enabled', 'disabled']) {
            const target = join(dirs[bucket], id)
            if (await pathExists(target)) {
                await rm(target, { recursive: true, force: true })
                removed = true
            }
        }
        if (removed) onToolsChanged?.()
        return removed
    }

    function getAgentTools() {
        const tools = []
        for (const entry of loaded.values()) {
            const { manifest, instance, ctx } = entry
            if ((manifest.kind !== 'tool' && manifest.kind !== 'diagnostic') || typeof instance.execute !== 'function') {
                continue
            }
            tools.push({
                name: manifest.toolName,
                label: manifest.name,
                source: 'plugin',
                description: `[只读扩展插件] ${manifest.description}`,
                parameters: manifest.parameters ?? { type: 'object', properties: {} },
                executionMode: 'sequential',
                async execute(_toolCallId, params = {}) {
                    try {
                        const result = await withTimeout(
                            Promise.resolve(instance.execute(params, ctx)),
                            executionTimeoutMs,
                            manifest.id,
                        )
                        entry.consecutiveErrors = 0
                        return {
                            content: [{ type: 'text', text: JSON.stringify({ status: 'ok', plugin: manifest.id, data: result ?? null }) }],
                            details: { pluginId: manifest.id },
                        }
                    } catch (error) {
                        await recordPluginFailure(entry, error)
                        return {
                            content: [{ type: 'text', text: JSON.stringify({ status: 'error', plugin: manifest.id, message: error.message }) }],
                            details: { pluginId: manifest.id, error: error.message },
                            isError: true,
                        }
                    }
                },
            })
        }
        return tools
    }

    async function dispatchStateChange(eventData) {
        for (const entry of [...loaded.values()]) {
            if (entry.manifest.kind !== 'watcher' || typeof entry.instance.onStateChange !== 'function') continue
            try {
                await withTimeout(
                    Promise.resolve(entry.instance.onStateChange(eventData, entry.ctx)),
                    executionTimeoutMs,
                    entry.manifest.id,
                )
                entry.consecutiveErrors = 0
            } catch (error) {
                await recordPluginFailure(entry, error)
            }
        }
    }

    async function dispatchPatrolTick(snapshot) {
        for (const entry of [...loaded.values()]) {
            if (entry.manifest.kind !== 'watcher' || typeof entry.instance.onPatrol !== 'function') continue
            try {
                await withTimeout(
                    Promise.resolve(entry.instance.onPatrol(snapshot, entry.ctx)),
                    executionTimeoutMs,
                    entry.manifest.id,
                )
                entry.consecutiveErrors = 0
            } catch (error) {
                await recordPluginFailure(entry, error)
            }
        }
    }

    async function disposeAll() {
        for (const id of [...loaded.keys()]) {
            await unloadOne(id)
        }
    }

    function createProposalTool() {
        return {
            name: 'propose_plugin',
            label: '生成插件草稿',
            description: '为家庭管家生成一个受控的只读扩展插件草稿（仅支持 diagnostic / watcher / tool），自动执行静态安全检查与单元测试；草稿需由用户在页面批准后才会启用。',
            parameters: {
                type: 'object',
                properties: {
                    id: { type: 'string', description: '插件唯一标识，小写字母开头，如 bedroom_humidity_watch' },
                    name: { type: 'string', description: '插件中文名称' },
                    kind: { type: 'string', enum: ['diagnostic', 'watcher', 'tool'] },
                    description: { type: 'string', description: '插件功能说明' },
                    toolName: { type: 'string', description: 'tool/diagnostic 插件的工具名，必须以 ext_ 开头' },
                    capabilities: {
                        type: 'array',
                        items: { type: 'string', enum: ['read_devices', 'read_diagnostics', 'read_memory', 'emit_alert'] },
                    },
                    code: { type: 'string', description: 'ESM 插件源码（导出 default 对象或 createPlugin(ctx) 工厂）' },
                    testCode: { type: 'string', description: '可选 node:test 单元测试代码' },
                },
                required: ['id', 'name', 'kind', 'description', 'code'],
            },
            executionMode: 'sequential',
            async execute(_toolCallId, params = {}) {
                try {
                    const outcome = await proposeDraft(params)
                    return {
                        content: [{
                            type: 'text',
                            text: JSON.stringify({
                                status: outcome.status,
                                id: outcome.plugin.id,
                                checkPassed: outcome.checkPassed,
                                checkOutput: outcome.checkOutput,
                                requiresHumanApproval: true,
                            }),
                        }],
                        details: { pluginDraftId: outcome.plugin.id },
                    }
                } catch (error) {
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ status: 'rejected', message: error.message }) }],
                        details: {},
                        isError: true,
                    }
                }
            },
        }
    }

    return {
        loadAllEnabled,
        listPlugins,
        proposeDraft,
        approveDraft,
        disablePlugin,
        enablePlugin,
        deletePlugin,
        getAgentTools,
        dispatchStateChange,
        dispatchPatrolTick,
        disposeAll,
        createProposalTool,
        status() {
            return {
                enabledCount: loaded.size,
                enabledIds: [...loaded.keys()],
            }
        },
    }
}
