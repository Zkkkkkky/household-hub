const sources = { builtin: '内置', plugin: '扩展插件', local: '本机', cli: '命令行' }
const categories = {
    tools: { label: '工具', summary: '对话中可调用的工具' },
    skills: { label: 'Skill', summary: '按需加载的技能指南' },
    cli: { label: 'CLI', summary: '可直接调用的命令行工具' },
}

// Presentation only. The registry controls membership, names, sources and full descriptions.
const toolGroups = {
    '设备与场景': {
        list_home_overview: '查看各房间的设备、异常状态和可用场景',
        read_home_device: '按房间或设备查询实时状态',
        read_lan_status: '查看 PS5、UU 加速盒热点和电信网关的局域网状态',
        read_ps5_center: '查询今日开机时长、局域网质量及可见的游戏和奖杯信息',
        wake_ps5: '从待机唤醒已配对的 PS5 并核对开机状态',
        request_ps5_standby: '向游戏中心发送待机请求，需本人在页面确认',
        diagnose_home_device: '查看设备异常、近期日志和厂商错误码',
        set_home_target_humidity: '调节加湿器或除湿机的目标湿度',
        set_water_dispenser_preset: '调整预设水温和水量，出水仍需手动操作',
        control_home_device: '控制灯光、空调、窗帘等家电',
        run_home_scene_or_script: '运行已配置的场景或脚本',
    },
    '日常工具': {
        get_weather: '按城市查当前天气、七天预报、降水概率和日出日落',
        get_current_time: '查询指定时区的日期、星期、农历和当前时间',
        calculate: '计算含小数、负数和括号的加减乘除算式',
        read_transfer_status: '查看本人中转站的文件数、空间占用和到期时间，不读取文件名或内容',
    },
    '记忆与偏好': {
        remember_household_fact: '保存家庭偏好、设备备注和故障记录',
        recall_household_memory: '查阅已保存的偏好、备注和近期提醒',
    },
    '定时任务': {
        create_schedule: '定时自主查询、分析并报告，或设置个人提醒和家庭巡检',
        list_schedules: '查看个人定时任务和家庭巡检',
        read_task_results: '查看本人最近的任务报告和提醒',
        update_schedule: '启停任务，修改标题或提醒内容',
        delete_schedule: '移除指定的定时任务',
    },
    '技能与扩展': {
        list_skills: '查看已加载的技能及其用途',
        load_skill: '读取技能的操作步骤和检查清单',
        propose_plugin: '生成只读插件草稿，审核通过后启用',
    },
    '系统诊断': {
        inspect_butler_runtime: '核对模型配置、工具和后台任务的运行状态',
        list_project_files: '浏览允许访问的项目文件',
        read_project_file: '查阅项目源码和文档片段',
        read_runtime_logs: '查看脱敏日志、巡检事件和设备操作记录',
    },
}

const skillBriefs = {
    'device-troubleshooting': '只读排查离线、停更或控制异常的设备',
    'home-briefing': '生成全屋状态简报或睡前巡检清单',
    'self-diagnostics': '检查管家配置、定时任务和运行日志',
}

function groupFor(item, kind) {
    if (kind === 'skills') return item.source === 'local' ? '本机技能' : '内置技能'
    if (kind === 'cli') return '命令行工具'
    if (item.source === 'plugin') return '扩展插件'
    return Object.keys(toolGroups).find(group => Object.hasOwn(toolGroups[group], item.id)) || '其他工具'
}

function briefFor(item, group) {
    const briefs = group === '内置技能' ? skillBriefs : toolGroups[group]
    if (briefs && Object.hasOwn(briefs, item.id)) return briefs[item.id]
}

// Icons are only presentation hints. New tools always appear, even without a custom icon.
const icons = {
    list_home_overview: 'M3 10 12 3l9 7v10H3ZM9 20v-7h6v7',
    read_home_device: 'M3 4h18v13H3ZM8 21h8m-4-4v4M6 11h3l2-4 2 7 2-3h3',
    read_lan_status: 'M2 8a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0M8 16a6 6 0 0 1 8 0M11 20h2',
    read_ps5_center: 'M7 6h10q3 0 4 6l1 5a2 2 0 0 1-3 2l-4-4H9l-4 4a2 2 0 0 1-3-2l1-5q1-6 4-6ZM5.5 10.5h4m-2-2v4m7-1h.1m2.5-2h.1',
    wake_ps5: 'M12 2v10M6 5a9 9 0 1 0 12 0',
    request_ps5_standby: 'M21 13a9 9 0 0 1-10-10A9 9 0 1 0 21 13Z',
    diagnose_home_device: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6M7 10h6m-3-3v6',
    set_home_target_humidity: 'M12 2C9 6 5 10 5 14a7 7 0 0 0 14 0c0-4-4-8-7-12ZM9 14q0 3 3 3',
    set_water_dispenser_preset: 'M4 3h16v18H4Zm0 7h16M9 6h6m-3 4v3m-3 3 1 5h4l1-5z',
    control_home_device: 'M3 7h3m4 0h11M3 17h11m4 0h3M6 4h4v6H6Zm8 10h4v6h-4Z',
    run_home_scene_or_script: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm5 4 6 4-6 4Z',
    get_weather: 'M6 15a4 4 0 0 1-1-7.9A6 6 0 0 1 16.7 7H18a4 4 0 0 1 0 8ZM8 18l-1 2m6-2-2 4m7-4-1 2',
    get_current_time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
    calculate: 'M6 2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM8 7h8m-8 5h.01M12 12h.01M16 12v5M8 17h.01M12 17h.01',
    read_transfer_status: 'M3 5h7l2 3h9v12H3ZM7 12h10l-2-2m2 6H7l2 2',
    remember_household_fact: 'M5 3h14v18l-7-5-7 5ZM9 9h6m-3-3v6',
    recall_household_memory: 'M3 12a9 9 0 1 1 2 6M3 6v6h6m3-5v5l4 2',
    inspect_butler_runtime: 'M2 12h5l3-8 4 16 3-8h5',
    list_project_files: 'M3 5h7l2 3h9v12H3Zm0 6h18',
    read_project_file: 'M8 6 2 12l6 6m8-12 6 6-6 6M14 3l-4 18',
    read_runtime_logs: 'M5 3h14v18H5Zm4 5h6m-6 4h6m-6 4h4',
    list_skills: 'M4 5h1m4 0h11M4 12h1m4 0h11M4 19h1m4 0h11',
    load_skill: 'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1Zm0 0v14',
    schedule: 'M3 5h18v16H3Zm0 5h18M8 3v4m8-4v4',
    terminal: 'M3 5h18v14H3Zm4 4 3 3-3 3m6 0h4',
    extension: 'M7 3v5m10-5v5M4 8h16m-14 0v4a6 6 0 0 0 12 0V8m-6 10v3',
}

function iconFor(kind, id) {
    if (kind === 'skills') return icons.load_skill
    if (kind === 'cli') return icons.terminal
    if (id.endsWith('_schedule') || id === 'list_schedules') return icons.schedule
    return icons[id] || icons.extension
}

export function createCapabilities({ byId, element, lineIcon, jsonRequest, formatTime, agentConfigured, onExpired }) {
    const panel = byId('capabilities')
    const toolbar = byId('capability-toolbar')
    const tabs = [...toolbar.querySelectorAll('[data-kind]')]
    const search = byId('capability-search')
    const refresh = byId('capability-refresh')
    const status = byId('capability-status')
    const time = byId('capability-time')
    const list = byId('capability-list')
    const empty = byId('capability-empty')
    const error = byId('capability-error')
    let kind = 'tools'
    let data = null
    let displayed = ''
    let version = 0

    function card(item, group) {
        const node = element('details', 'capability-card')
        const header = element('summary')
        const icon = element('span', 'capability-icon')
        icon.setAttribute('aria-hidden', 'true')
        icon.append(lineIcon(iconFor(kind, item.id)))
        const title = element('span')
        const brief = briefFor(item, group)
        title.append(element('strong', null, item.name), element('span', 'capability-brief', brief || item.description))
        header.append(icon, title, element('code', null, item.id))
        const detail = element('div', 'capability-detail')
        if (brief) detail.append(element('p', null, item.description))
        const meta = element('footer')
        meta.append(element('code', null, item.id), element('span', null, sources[item.source]))
        for (const tag of item.tags || []) meta.append(element('span', null, tag))
        detail.append(meta)
        node.append(header, detail)
        return node
    }

    function groupSection(name, items) {
        const section = element('section', 'capability-group')
        const heading = element('header', 'group-label')
        const body = element('div', 'group-body')
        const source = kind === 'tools' && items[0].source === 'builtin' ? '内置 · ' : ''
        heading.append(element('h2', null, name), element('p', null, `${source}${items.length} 项`))
        body.append(...items.map(item => card(item, name)))
        section.append(heading, body)
        return section
    }

    function showEmpty(title, hint, icon) {
        empty.querySelector('.empty-icon').replaceChildren(lineIcon(icon))
        empty.querySelector('h2').textContent = title
        empty.querySelector('p').textContent = hint
        empty.hidden = false
    }

    function render() {
        for (const tab of tabs) {
            tab.setAttribute('aria-pressed', String(tab.dataset.kind === kind))
            tab.querySelector('span').textContent = data?.[tab.dataset.kind].length ?? '—'
        }
        if (!data) {
            displayed = ''
            list.replaceChildren()
            empty.hidden = true
            time.textContent = ''
            status.textContent = refresh.disabled ? '正在读取能力清单…' : ''
            return
        }
        time.textContent = refresh.disabled ? '正在刷新…' : `${formatTime(data.checkedAt)} 更新`
        const { label, summary } = categories[kind]
        const query = search.value.trim().toLowerCase()
        // Keep text selections and scroll position intact on an unchanged automatic refresh.
        const key = JSON.stringify([kind, query, data[kind]])
        if (key === displayed) return
        displayed = key
        list.replaceChildren()
        empty.hidden = true
        const groups = new Map()
        let count = 0
        for (const item of data[kind]) {
            const group = groupFor(item, kind)
            const fields = [item.name, item.id, item.description, sources[item.source], group, briefFor(item, group), ...(item.tags || [])]
            if (query && !fields.some(text => text?.toLowerCase().includes(query))) continue
            if (!groups.has(group)) groups.set(group, [])
            groups.get(group).push(item)
            count++
        }
        status.textContent = query ? `找到 ${count} 项` : agentConfigured ? summary : '对话模型尚未配置'
        if (count) {
            for (const [name, items] of groups) list.append(groupSection(name, items))
        } else if (query) {
            showEmpty(`没有匹配的${label}`, '换个关键词，或清空搜索框查看全部。', icons.diagnose_home_device)
        } else {
            showEmpty(`暂未接入${kind === 'tools' ? '' : ' '}${label}`,
                kind === 'cli' ? '仅用于安装、部署或测试的命令不计入清单。' : '接入后点击刷新即可查看。',
                iconFor(kind, ''))
        }
    }

    async function load() {
        if (panel.hidden) return
        const current = ++version
        toolbar.hidden = false
        refresh.disabled = true
        error.hidden = true
        if (!data) render()
        else time.textContent = '正在刷新…'
        try {
            const next = await jsonRequest('/api/capabilities')
            if (current !== version) return
            if (!Object.keys(categories).every(key => Array.isArray(next?.[key]))) {
                throw new Error('能力清单格式错误。')
            }
            data = next
        } catch (err) {
            if (current !== version) return
            if (err.status === 401) return onExpired()
            error.textContent = data ? '刷新失败，仍显示上次读取的清单。' : '无法读取能力清单，请点击刷新重试。'
            error.hidden = false
        } finally {
            if (current === version) {
                refresh.disabled = false
                render()
            }
        }
    }

    function reset(message) {
        version++
        data = null
        kind = 'tools'
        search.value = ''
        refresh.disabled = false
        toolbar.hidden = true
        error.hidden = true
        render()
        showEmpty('查看管家能力', message || '连接 Home Assistant 后即可查看工具、Skill 和 CLI。', icons.extension)
    }

    function showFirstResult() {
        // On the phone the panel scrolls. On desktop the document does.
        panel.scrollTop = 0
        panel.ownerDocument.scrollingElement.scrollTop = 0
        render()
    }

    for (const tab of tabs) {
        tab.addEventListener('click', () => {
            if (kind === tab.dataset.kind) return
            kind = tab.dataset.kind
            search.value = ''
            showFirstResult()
        })
    }
    search.addEventListener('input', showFirstResult)
    refresh.addEventListener('click', load)
    return { load, reset }
}
