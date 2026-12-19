import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultProjectRoot = fileURLToPath(new URL('..', import.meta.url))
const allowedRootExtensions = new Set(['.md', '.sh', '.ps1'])
const allowedRootExact = new Set(['.gitignore'])
const allowedSubtrees = new Set(['web', 'home-assistant', 'skills', 'archive', 'docs'])
const allowedExactRelative = new Set(['migration/restore-home-assistant.mjs'])
const deniedPathSegments = new Set(['.git', 'node_modules', 'runtime'])
const deniedExtensions = new Set(['.env', '.key', '.gpg', '.sqlite', '.sqlite-wal', '.sqlite-shm', '.db', '.pem', '.p12', '.pfx'])
const allowedTextExtensions = new Set([
    '.mjs', '.js', '.json', '.md', '.txt', '.py', '.yaml', '.yml',
    '.html', '.css', '.sh', '.ps1', '.gitignore', '',
])
const maxReadLines = 200
const maxReadBytes = 16_384

export function redactSensitiveText(input) {
    return String(input ?? '')
        .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]')
        .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization|cookie)\s*[:=]\s*)([^\s,;'"`]+)/gi, '$1[REDACTED]')
        .replace(/\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g, '[REDACTED_MAC]')
        .replace(/\b(?!127\.0\.0\.1\b)(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/g, '[REDACTED_LAN_IP]')
        .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
}

function toPosix(pathValue) {
    return String(pathValue ?? '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
}

function isAllowedRelativePath(posixRel) {
    if (!posixRel || posixRel.includes('\0')) return false
    const segments = posixRel.split('/')
    if (segments.some((seg) => !seg || seg === '.' || seg === '..' || deniedPathSegments.has(seg))) {
        return false
    }
    const lower = posixRel.toLowerCase()
    for (const ext of deniedExtensions) {
        if (lower.endsWith(ext)) return false
    }
    if (allowedExactRelative.has(posixRel)) return true
    if (segments.length === 1) {
        return allowedRootExact.has(posixRel) || allowedRootExtensions.has(extname(posixRel).toLowerCase())
    }
    if (!allowedSubtrees.has(segments[0])) return false
    const ext = extname(posixRel).toLowerCase()
    if (segments[0] === 'docs') return ext === '.md'
    return allowedTextExtensions.has(ext)
}

export function resolveAllowedProjectFile(relativePath, { projectRoot = defaultProjectRoot } = {}) {
    if (typeof relativePath !== 'string' || !relativePath.trim()) {
        throw new Error('请提供有效的项目相对路径。')
    }
    if (isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath)) {
        throw new Error('禁止访问绝对路径，请使用项目内相对路径。')
    }
    const rootReal = realpathSync(projectRoot)
    const posixRel = toPosix(relativePath.trim())
    if (!isAllowedRelativePath(posixRel)) {
        throw new Error(`安全策略拒绝读取路径：${posixRel}`)
    }
    const candidate = resolve(rootReal, posixRel)
    if (!existsSync(candidate)) {
        throw new Error(`未找到文件：${posixRel}`)
    }
    const realTarget = realpathSync(candidate)
    const relFromRoot = toPosix(relative(rootReal, realTarget))
    if (relFromRoot.startsWith('..') || isAbsolute(relFromRoot) || !isAllowedRelativePath(relFromRoot)) {
        throw new Error(`安全策略拒绝访问符号链接或越界路径：${posixRel}`)
    }
    const info = statSync(realTarget)
    if (!info.isFile()) {
        throw new Error(`目标不是普通文件：${posixRel}`)
    }
    return { realPath: realTarget, relativePath: relFromRoot, size: info.size }
}

export function listAllowedProjectFiles({ subdir = '', query = '', limit = 80, projectRoot = defaultProjectRoot } = {}) {
    const rootReal = realpathSync(projectRoot)
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 80))
    const cleanSubdir = toPosix(subdir)
    const cleanQuery = String(query ?? '').trim().toLowerCase()
    const results = []

    function walk(dirPath, relPrefix) {
        if (results.length >= safeLimit) return
        let entries
        try {
            entries = readdirSync(dirPath, { withFileTypes: true })
        } catch {
            return
        }
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
            if (results.length >= safeLimit) break
            if (entry.isSymbolicLink()) continue
            const name = entry.name
            if (deniedPathSegments.has(name)) continue
            const nextRel = relPrefix ? `${relPrefix}/${name}` : name
            if (entry.isDirectory()) {
                if (!relPrefix && !allowedSubtrees.has(name) && name !== 'migration') continue
                if (relPrefix === 'migration') continue
                walk(join(dirPath, name), nextRel)
            } else if (entry.isFile()) {
                if (!isAllowedRelativePath(nextRel)) continue
                if (cleanSubdir && nextRel !== cleanSubdir && !nextRel.startsWith(`${cleanSubdir}/`)) continue
                if (cleanQuery && !nextRel.toLowerCase().includes(cleanQuery)) continue
                results.push(nextRel)
            }
        }
    }

    walk(rootReal, '')
    return { count: results.length, truncated: results.length >= safeLimit, files: results }
}

export function readAllowedProjectFile(relativePath, { startLine = 1, maxLines = 120, projectRoot = defaultProjectRoot } = {}) {
    const { realPath, relativePath: safePath } = resolveAllowedProjectFile(relativePath, { projectRoot })
    const raw = readFileSync(realPath, 'utf8')
    const allLines = raw.split(/\r?\n/)
    const start = Math.max(1, Math.min(allLines.length || 1, Number(startLine) || 1))
    const count = Math.max(1, Math.min(maxReadLines, Number(maxLines) || 120))
    const slice = allLines.slice(start - 1, start - 1 + count)
    let content = redactSensitiveText(slice.join('\n'))
    let truncated = start - 1 + slice.length < allLines.length
    if (Buffer.byteLength(content, 'utf8') > maxReadBytes) {
        content = content.slice(0, maxReadBytes)
        truncated = true
    }
    return {
        path: safePath,
        totalLines: allLines.length,
        startLine: start,
        endLine: start + slice.length - 1,
        truncated,
        content,
    }
}

export function readSanitizedRuntimeLogs({ source = 'all', maxLines = 60, projectRoot = defaultProjectRoot, memoryStore = null } = {}) {
    const rootReal = realpathSync(projectRoot)
    const runtimeDir = join(rootReal, 'runtime')
    const safeLines = Math.max(10, Math.min(120, Number(maxLines) || 60))
    const logFiles = [
        { key: 'dashboard_stdout', file: 'dashboard-windows.log' },
        { key: 'dashboard_stderr', file: 'dashboard-windows-error.log' },
        { key: 'dashboard_mac', file: 'dashboard.log' },
    ]

    const logs = {}
    for (const item of logFiles) {
        if (source !== 'all' && source !== item.key) continue
        const full = join(runtimeDir, item.file)
        if (!existsSync(full)) continue
        try {
            const raw = readFileSync(full, 'utf8')
            const lines = raw.split(/\r?\n/).filter((line) => line.length > 0)
            logs[item.key] = {
                totalLines: lines.length,
                tail: lines.slice(-safeLines).map((line) => redactSensitiveText(line).slice(0, 400)),
            }
        } catch {
            logs[item.key] = { status: 'unreadable' }
        }
    }

    const recentEvents = memoryStore
        ? memoryStore.listPatrolEvents({ limit: 15 }).map((event) => ({
            id: event.id,
            kind: event.kind,
            source: event.source,
            severity: event.severity,
            title: redactSensitiveText(event.title),
            summary: redactSensitiveText(event.summary).slice(0, 300),
            acknowledged: event.acknowledged,
            createdAt: event.createdAt,
        }))
        : []

    const recentAudit = memoryStore
        ? memoryStore.listActionAudit(15).map((entry) => ({
            id: entry.id,
            source: entry.source,
            deviceName: entry.deviceName,
            room: entry.room,
            entityId: entry.entityId,
            service: `${entry.domain}.${entry.service}`,
            outcomeStatus: entry.outcomeStatus,
            createdAt: entry.createdAt,
        }))
        : []

    return { logs, recentEvents, recentAudit }
}

function jsonResult(value) {
    return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} }
}

export function createSelfInspectTools({
    projectRoot = defaultProjectRoot,
    getRuntimeSummary,
    memoryStore = null,
    recordTool = () => {},
} = {}) {
    return [
        {
            name: 'inspect_butler_runtime',
            label: '自检运行态',
            description: '只读查看家庭管家自身当前的运行框架（Pi）、实际模型/Provider、工具清单、记忆统计、24×7 巡检状态、扩展插件、定时任务、待确认操作和已加载 Skill。回答关于自身模型、配置或能力的问题前必须调用此工具。',
            parameters: { type: 'object', properties: {} },
            executionMode: 'sequential',
            async execute() {
                recordTool('inspect_butler_runtime')
                try {
                    const summary = typeof getRuntimeSummary === 'function' ? await getRuntimeSummary() : {}
                    return jsonResult({ status: 'ok', runtime: summary })
                } catch (error) {
                    return jsonResult({ status: 'error', message: redactSensitiveText(error?.message || '无法读取运行态信息。') })
                }
            },
        },
        {
            name: 'list_project_files',
            label: '列出项目文件',
            description: '只读列出家庭管家项目白名单目录中的源码、技能与文档文件（不包含敏感运行配置或密钥）。',
            parameters: {
                type: 'object',
                properties: {
                    subdir: { type: 'string', description: '可选子目录过滤，如 web、skills、home-assistant' },
                    query: { type: 'string', description: '可选文件名关键字过滤' },
                },
            },
            executionMode: 'sequential',
            async execute(_id, { subdir = '', query = '' } = {}) {
                recordTool('list_project_files')
                try {
                    return jsonResult({ status: 'ok', ...listAllowedProjectFiles({ subdir, query, projectRoot }) })
                } catch (error) {
                    return jsonResult({ status: 'error', message: redactSensitiveText(error?.message || '列举项目文件失败。') })
                }
            },
        },
        {
            name: 'read_project_file',
            label: '只读查看源码',
            description: '只读查看项目白名单内的源码或文档片段（最多 200 行，自动脱敏），用于自我诊断行为与排查问题。严禁读取 runtime 下的密钥或环境文件。',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: '项目内相对路径，如 web/agent.mjs 或 README.md' },
                    startLine: { type: 'integer', description: '起始行号（从 1 开始）' },
                    maxLines: { type: 'integer', description: '最多读取行数（1 到 200）' },
                },
                required: ['path'],
            },
            executionMode: 'sequential',
            async execute(_id, { path, startLine = 1, maxLines = 120 } = {}) {
                recordTool('read_project_file')
                try {
                    return jsonResult({ status: 'ok', ...readAllowedProjectFile(path, { startLine, maxLines, projectRoot }) })
                } catch (error) {
                    return jsonResult({ status: 'rejected', message: redactSensitiveText(error?.message || '无法读取该文件。') })
                }
            },
        },
        {
            name: 'read_runtime_logs',
            label: '只读运行日志',
            description: '只读查看家庭管家近期脱敏后的服务日志、后台巡检事件与设备控制审计记录，用于自我排障。',
            parameters: {
                type: 'object',
                properties: {
                    source: { type: 'string', enum: ['all', 'dashboard_stdout', 'dashboard_stderr', 'dashboard_mac'] },
                    maxLines: { type: 'integer', description: '每个日志最多返回尾部行数（10 到 120）' },
                },
            },
            executionMode: 'sequential',
            async execute(_id, { source = 'all', maxLines = 60 } = {}) {
                recordTool('read_runtime_logs')
                try {
                    return jsonResult({
                        status: 'ok',
                        ...readSanitizedRuntimeLogs({ source, maxLines, projectRoot, memoryStore }),
                    })
                } catch (error) {
                    return jsonResult({ status: 'error', message: redactSensitiveText(error?.message || '无法读取运行日志。') })
                }
            },
        },
    ]
}
