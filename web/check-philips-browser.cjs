// Optional Playwright regression. The page, API and event stream are all
// intercepted in the browser, without opening a server or contacting devices.
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require('playwright')

async function check(browser, width) {
    const mobile = width < 600
    const context = await browser.newContext({
        locale: 'zh-CN', isMobile: mobile, hasTouch: mobile,
        viewport: { width, height: mobile ? 740 : 900 }, serviceWorkers: 'block',
    })
    const writes = [], errors = []
    const sessionStamp = 'simulation'
    let stamp = Date.parse('2026-12-18T12:00:00Z')
    let current = 'ice', blocked = false, status = '直连正常'
    let options = ['ambient', 'ice', 45, 95]
    const mode = { ambient: '常温', ice: '冰水' }
    function device() {
        function preset(id, name, field, value, available, unit) {
            return {
                id, name, domain: 'sensor', state: mode[value] || String(value), unit: mode[value] ? null : unit,
                controls: blocked ? [] : [{ action: 'set_preset', field, value, label: name,
                    options: available.map(v => ({ value: v, label: mode[v] || v + ' ' + unit })) }],
            }
        }
        return {
            id: 'philips_water_mock', philipsDirect: true, philipsWater: true, name: '飞利浦净水器', room: '测试区',
            waterStatus: status, controlNote: status, waterSyncedAt: new Date(stamp).toISOString(),
            controlBlocked: blocked, entities: [
                preset('sensor.temp', '预设水温', 'temperature', current, options, '°C'),
                preset('sensor.volume', '预设水量', 'volumeMl', 150, [150, 250], 'mL'),
                ...['净水 TDS', '滤芯寿命', '累计用水量', '平均 TDS'].map((name, i) =>
                    ({ name, state: String(i), domain: 'sensor', id: 'sensor.water_' + i, controls: [] })),
            ],
        }
    }
    try {
        const page = await context.newPage()
        page.setDefaultTimeout(5000)
        page.on('pageerror', err => errors.push(err.message))
        await page.addInitScript(() => {
            window.EventSource = class extends EventTarget {
                constructor() { super(); window.feed = this }
                close() {}
            }
        })
        await context.route('**/*', async route => {
            const request = route.request()
            const { origin, pathname } = new URL(request.url())
            if (origin !== 'https://dashboard.test') return route.abort()
            if (pathname === '/' || /^\/[a-zA-Z0-9.-]+$/.test(pathname)) {
                return route.fulfill({ path: path.join(__dirname, 'public', pathname === '/' ? 'index.html' : pathname) })
            }
            const json = data => route.fulfill({ json: { sessionStamp, ...data } })
            if (pathname === '/api/session') return json({ authenticated: true, dashboardVersion: 3, philipsDirect: true })
            if (pathname === '/api/devices') return json({ devices: [device()], sourceStatus: 'direct' })
            if (pathname === '/api/devices/control') {
                writes.push(request.postDataJSON())
                blocked = true
                stamp += 1000
                status = '正在复查，显示上次读数。'
                return json({ status: 'unconfirmed', message: '尚未确认，请刷新核对。' })
            }
            return json({ turns: [], schedules: [], pending: [], skills: [], events: [], suggestions: [], plugins: [] })
        })
        await page.goto('https://dashboard.test/#devices')
        await page.waitForFunction(() => Boolean(window.feed))
        await page.locator('.device-card').filter({ hasText: '飞利浦净水器' }).click()
        const details = page.locator('#detail-entities')
        const temp = details.locator('[data-entity="sensor.temp"]')
        const volume = details.locator('[data-entity="sensor.volume"] select')
        const change = async message => {
            stamp += 1000
            status = message
            await page.evaluate(() => window.feed.dispatchEvent(new Event('water_changed')))
            await page.locator('#detail-note').filter({ hasText: status }).waitFor()
        }
        assert.equal(await temp.locator('select').inputValue(), 'ice')
        await volume.selectOption('250')
        // Some WebViews deliver only change. A background refresh may reorder options.
        await temp.locator('select').evaluate(el => {
            el.value = '95'
            el.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await temp.locator('button').focus()
        options = ['ambient', 45, 'ice']
        await change('暂不提供热水档')
        assert.equal(await temp.locator('button').isDisabled(), true)
        assert.equal(await temp.locator('select').inputValue(), '')
        assert.equal(writes.length, 0)
        options = [45, 'ambient', 95, 'ice']
        await change('档位列表已更新')
        assert.equal(await temp.locator('select').inputValue(), '95')
        assert.match(await temp.locator('button').innerText(), /95 °C/)
        assert.equal(await volume.inputValue(), '250')
        assert.equal(await details.evaluate(el => el.scrollWidth > el.clientWidth + 1), false)
        // Browser form restoration can silently change the select. Never send
        // ambient when the button the user has just clicked still shows 95 °C.
        await temp.locator('select').evaluate(el => { el.value = 'ambient' })
        await temp.locator('button').click()
        assert.match(await temp.locator('button').innerText(), /常温/)
        assert.equal(writes.length, 0)
        await temp.locator('select').selectOption('95')
        await temp.locator('button').click()
        await page.locator('#detail-note').filter({ hasText: '正在复查' }).waitFor()
        assert.deepEqual(writes.map(w => w.params), [{ temperature: 95 }])
        assert.equal(await details.locator('select').count(), 0)
        assert.equal(await details.locator('.entity-reading').count(), 6)
        assert.match(await details.innerText(), /请求设为 95 °C/)
        blocked = false
        await change('水温未同步，设备上报冰水')
        assert.equal(await details.locator('.unconfirmed').count(), 0)
        assert.equal(await temp.locator('select').inputValue(), 'ice')
        assert.equal(await volume.inputValue(), '250')
        await temp.locator('button').focus()
        current = 95
        await change('直连正常')
        assert.equal(await details.locator('.entity-reading').first().innerText(), '95 °C')
        assert.equal(await temp.locator('select').inputValue(), '95')
        assert.equal(await volume.inputValue(), '250')
        assert.equal(writes.length, 1)
        assert.deepEqual(errors, [])
        console.log('OK Philips water presets', width)
    } finally { await context.close() }
}

async function main() {
    const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [
        '--disable-background-networking', '--disable-sync', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND',
    ] })
    try {
        for (const width of [1440, 390, 320]) await check(browser, width)
    } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
