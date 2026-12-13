import assert from 'node:assert/strict'
import test from 'node:test'
import { createCapabilities } from './public/capabilities.js'

class Node extends EventTarget {
    parts = new Map()
    children = []
    value = ''
    querySelector(key) {
        if (!this.parts.has(key)) this.parts.set(key, new Node())
        return this.parts.get(key)
    }
    setAttribute(key, value) { this[key] = value }
    replaceChildren(...children) { this.children = children }
    append(...children) { this.children.push(...children) }
    findByClass(name) {
        if (this.className === name) return this
        for (const child of this.children) {
            const result = child.findByClass(name)
            if (result) return result
        }
    }
}

function fixture(jsonRequest) {
    const root = new Node()
    const byId = id => root.querySelector(id)
    byId('capabilities').ownerDocument = { scrollingElement: root }
    const tabs = ['tools', 'skills', 'cli'].map(kind => Object.assign(new Node(), { dataset: { kind } }))
    byId('capability-toolbar').querySelectorAll = () => tabs
    const view = createCapabilities({
        byId, agentConfigured: true, jsonRequest,
        element: (tag, className, textContent) => Object.assign(new Node(), { tag, className, textContent }),
        lineIcon: () => new Node(), formatTime: value => value, onExpired: () => view.reset('重新连接'),
    })
    const search = byId('capability-search')
    return {
        ...view, byId, tabs, list: byId('capability-list'), empty: byId('capability-empty'),
        select: index => tabs[index].dispatchEvent(new Event('click')),
        search(value) {
            search.value = value
            search.dispatchEvent(new Event('input'))
        },
    }
}

const data = {
    checkedAt: '10:00',
    tools: [
        { id: 'read_home_device', name: '设备状态', description: '查看状态', source: 'builtin' },
        { id: 'ext_summary', name: '摘要', description: '统计设备', source: 'plugin' },
    ],
    skills: [{ id: 'guide', name: '指南', tags: ['briefing'], description: '汇总', source: 'local' }],
    cli: [],
}

test('capability counts and scoped search use the current registry, including newly registered CLI entries', async () => {
    const ui = fixture(async () => structuredClone(data))
    await ui.load()
    assert.deepEqual(ui.tabs.map(tab => tab.querySelector('span').textContent), [2, 1, 0])
    const card = ui.list.findByClass('capability-card')
    assert.equal(card.tag, 'details')
    assert.equal(card.children[0].tag, 'summary')
    assert.equal(card.findByClass('capability-detail').children[0].textContent, '查看状态')
    assert.equal(ui.list.children[0].findByClass('group-label').children[0].textContent, '设备与场景')
    assert.equal(ui.list.children[1].findByClass('group-label').children[0].textContent, '扩展插件')
    await ui.load()
    assert.equal(ui.list.findByClass('capability-card'), card)
    const panel = ui.byId('capabilities')
    panel.ownerDocument.scrollingElement.scrollTop = 600
    ui.search('HOME_DEVICE')
    assert.equal(panel.ownerDocument.scrollingElement.scrollTop, 0)
    assert.equal(ui.list.children.length, 1)
    ui.search('按房间')
    assert.equal(ui.list.findByClass('capability-brief').textContent, '按房间或设备查询实时状态')
    ui.search('场景')
    assert.equal(ui.list.children.length, 1)
    ui.search('插件')
    assert.equal(ui.list.findByClass('capability-brief').textContent, '统计设备')
    panel.scrollTop = 400
    ui.select(1)
    assert.equal(panel.scrollTop, 0)
    assert.equal(ui.byId('capability-search').value, '')
    ui.search('briefing')
    assert.equal(ui.list.children.length, 1)
    ui.search('不存在')
    assert.equal(ui.list.children.length, 0)
    assert.equal(ui.empty.hidden, false)
    ui.select(2)
    assert.equal(ui.empty.querySelector('h2').textContent, '暂未接入 CLI')
    const cli = fixture(async () => ({ ...data, cli: [{ id: 'report', name: '报告', description: '汇总', source: 'cli' }] }))
    cli.select(2)
    await cli.load()
    assert.equal(cli.list.children.length, 1)
    assert.equal(cli.empty.hidden, true)
})

test('refresh failure keeps the previous list, while session expiry clears it and invalidates late responses', async () => {
    const delayed = Promise.withResolvers()
    const replies = [data, new Error('offline'), delayed.promise, Object.assign(new Error(), { status: 401 })]
    const ui = fixture(async () => {
        const reply = replies.shift()
        if (reply instanceof Error) throw reply
        return reply
    })
    await ui.load()
    await ui.load()
    assert.equal(ui.byId('capability-error').hidden, false)
    assert.equal(ui.list.children.length, 2)
    const pending = ui.load()
    await ui.load()
    delayed.resolve(data)
    await pending
    assert.equal(ui.list.children.length, 0)
    assert.equal(ui.byId('capability-toolbar').hidden, true)
    assert.equal(ui.empty.querySelector('p').textContent, '重新连接')
})
