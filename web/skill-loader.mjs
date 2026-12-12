import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultBuiltinDir = fileURLToPath(new URL('../skills', import.meta.url))
const defaultLocalDir = fileURLToPath(new URL('../runtime/skills', import.meta.url))
const validSkillId = /^[a-z0-9][a-z0-9_-]{1,47}$/
const maxSkillBytes = 16_384

export function parseSkillMarkdown(raw, fallbackId) {
    const text = String(raw ?? '').replace(/^\uFEFF/, '')
    let name = fallbackId
    let description = ''
    let tags = []
    let body = text.trim()

    const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
    if (fmMatch) {
        const [, header, rest] = fmMatch
        body = rest.trim()
        for (const line of header.split(/\r?\n/)) {
            const pair = line.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.*)\s*$/)
            if (!pair) continue
            const key = pair[1].toLowerCase()
            const val = pair[2].replace(/^['"]|['"]$/g, '').trim()
            if (key === 'name' && val) name = val.slice(0, 64)
            else if (key === 'description' && val) description = val.slice(0, 240)
            else if (key === 'tags' && val) {
                tags = val.replace(/^\[|\]$/g, '').split(',').map((t) => t.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean).slice(0, 8)
            }
        }
    }
    if (!description) {
        const firstLine = body.split(/\r?\n/).find((line) => line.trim() && !line.trim().startsWith('#'))
        description = (firstLine || name).trim().slice(0, 200)
    }
    if (Buffer.byteLength(body, 'utf8') > maxSkillBytes) {
        body = body.slice(0, maxSkillBytes)
    }
    return { name, description, tags, content: body }
}

function scanDirectory(dirPath, source) {
    const found = new Map()
    if (!dirPath || !existsSync(dirPath)) return found
    let entries
    try {
        entries = readdirSync(dirPath, { withFileTypes: true })
    } catch {
        return found
    }
    for (const entry of entries) {
        if (!entry.isDirectory() || !validSkillId.test(entry.name)) continue
        const skillFile = join(dirPath, entry.name, 'SKILL.md')
        if (!existsSync(skillFile)) continue
        try {
            const raw = readFileSync(skillFile, 'utf8')
            const parsed = parseSkillMarkdown(raw, entry.name)
            found.set(entry.name, {
                id: entry.name,
                source,
                ...parsed,
            })
        } catch {
            // Skip malformed skill files rather than crashing the butler.
        }
    }
    return found
}

function jsonResult(value) {
    return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} }
}

export function createSkillRegistry({
    builtinDir = defaultBuiltinDir,
    localDir = process.env.HOUSEHOLD_SKILLS_DIR?.trim() || defaultLocalDir,
} = {}) {
    function loadMap() {
        const merged = scanDirectory(builtinDir, 'builtin')
        for (const [id, skill] of scanDirectory(localDir, 'local')) {
            merged.set(id, skill)
        }
        return merged
    }

    function listSkills() {
        return [...loadMap().values()]
            .map(({ id, name, description, tags, source }) => ({ id, name, description, tags, source }))
            .sort((a, b) => a.id.localeCompare(b.id))
    }

    function loadSkill(id) {
        if (typeof id !== 'string' || !validSkillId.test(id.trim())) return null
        return loadMap().get(id.trim()) ?? null
    }

    function promptSummary() {
        const skills = listSkills()
        if (!skills.length) return ''
        return skills.map((s) => `- ${s.id} (${s.name}): ${s.description}`).join('\n')
    }

    function createSkillTools(recordTool = () => {}) {
        return [
            {
                name: 'list_skills',
                label: '列出可用技能',
                description: '列出家庭管家已加载的 SKILL.md 技能目录与简要用途。',
                parameters: { type: 'object', properties: {} },
                executionMode: 'sequential',
                async execute() {
                    recordTool('list_skills')
                    return jsonResult({ status: 'ok', skills: listSkills() })
                },
            },
            {
                name: 'load_skill',
                label: '加载技能指南',
                description: '按需读取指定 Skill 的完整 SKILL.md 操作流程与检查清单。处理对应场景前应先加载相关技能。',
                parameters: {
                    type: 'object',
                    properties: {
                        id: { type: 'string', description: '技能 ID，例如 self-diagnostics 或 device-troubleshooting' },
                    },
                    required: ['id'],
                },
                executionMode: 'sequential',
                async execute(_id, { id } = {}) {
                    recordTool('load_skill')
                    const skill = loadSkill(id)
                    if (!skill) {
                        return jsonResult({
                            status: 'not_found',
                            available: listSkills().map((item) => item.id),
                        })
                    }
                    return jsonResult({ status: 'ok', skill })
                },
            },
        ]
    }

    return {
        listSkills,
        loadSkill,
        promptSummary,
        createSkillTools,
        status() {
            const skills = listSkills()
            return { count: skills.length, ids: skills.map((s) => s.id) }
        },
    }
}
