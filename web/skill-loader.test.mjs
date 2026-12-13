import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSkillRegistry } from './skill-loader.mjs'

test('skill registry discovers builtin skills, supports local overrides, and serves tools', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'household-skills-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const builtinDir = join(dir, 'builtin')
    const localDir = join(dir, 'local')
    mkdirSync(join(builtinDir, 'home-check'), { recursive: true })
    mkdirSync(join(localDir, 'home-check'), { recursive: true })
    mkdirSync(join(localDir, 'custom-night'), { recursive: true })

    writeFileSync(join(builtinDir, 'home-check', 'SKILL.md'), '---\nname: 内置检查\ndescription: 默认检查流程\n---\n# 步骤\n1. 查设备\n')
    writeFileSync(join(localDir, 'home-check', 'SKILL.md'), '---\nname: 本机覆盖检查\ndescription: 本机定制检查流程\ntags: [local, check]\n---\n# 定制步骤\n1. 先看客厅\n')
    writeFileSync(join(localDir, 'custom-night', 'SKILL.md'), '---\nname: 晚间巡检\ndescription: 晚间例行核对\n---\n关灯并检查湿度\n')

    const registry = createSkillRegistry({ builtinDir, localDir })
    const listed = registry.listSkills()
    assert.equal(listed.length, 2)
    const overridden = listed.find((s) => s.id === 'home-check')
    assert.equal(overridden.source, 'local')
    assert.equal(overridden.name, '本机覆盖检查')
    assert.ok(registry.promptSummary().includes('custom-night'))

    const tools = registry.createSkillTools()
    const loadTool = tools.find((item) => item.name === 'load_skill')
    const loaded = JSON.parse((await loadTool.execute('s1', { id: 'home-check' })).content[0].text)
    assert.equal(loaded.status, 'ok')
    assert.ok(loaded.skill.content.includes('先看客厅'))

    const missing = JSON.parse((await loadTool.execute('s2', { id: 'nonexistent' })).content[0].text)
    assert.equal(missing.status, 'not_found')
})
