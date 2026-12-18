// Optional browser regression. Only the static dashboard is real. All API
// responses and SSE events are served by this process on a random loopback port.
const { chromium } = require('playwright')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const base = path.join(__dirname,'public')
const mime = {'.js':'text/javascript','.html':'text/html','.png':'image/png','.css':'text/css','.webmanifest':'application/manifest+json'}
const ts = () => new Date().toISOString()
const clients = new Set()
let sim
const errors = []
const extra = process.env.V3_EXTRA === '1'
const testVoice = process.env.CHAT_VOICE === '1'
const testHistory = process.env.CHAT_HISTORY === '1'
// V35_CATALOG=1 exercises only the simulated migration and direct-device UI.
const testCatalog = process.env.V35_CATALOG === '1'
const pilotId = '11111111-2222-4333-8444-555555555555'
const water = { room:'模拟厨房', name:'飞利浦饮水机' }
function reset(auth, trusted) {
    sim = { auth, trusted, stamp:'mock-a', epoch:'mock-epoch', rev:1, state:'off', name:'模拟台灯', calls:{}, mode:'eco', denied:false }
}
function snapshot() {
    const now = ts()
    return { sessionStamp:sim.stamp, epoch:sim.epoch, revision:sim.rev, sourceStatus:'live', updatedAt:now, syncedAt:now, scripts:[], scenes:[],
        devices:[{id:'lamp', room:'试验室', name:sim.name, entities:[{id:'light.mock',name:'测试灯',domain:'light',state:sim.state,attributes:{},controls:[],reportedAt:now}]}] }
}
function emit(type, payload, client) {
    for (const res of client ? [client] : clients) res.write('event: '+ type+'\ndata: '+JSON.stringify(payload)+'\n\n')
}

async function pilotApi(req, url, json) {
    if (req.headers['x-dashboard-session'] !== sim.stamp) return json({error:'模拟会话已切换'},403)
    const catalog = url.pathname === '/api/catalog'
    if (catalog && sim.haDown) return json({error:'模拟 HA 暂不可用'},503)
    if (req.method === 'POST') {
        let raw = ''
        for await (const chunk of req) raw += chunk
        const input = JSON.parse(raw)
        if (input.id !== pilotId || input.version !== sim.version || !input.confirmed || input.sessionStamp !== sim.stamp) {
            errors.push('wrong target, grant or version')
            return json({error:'无效目标'},409)
        }
        if (catalog) {
            sim.actions.push(input.action)
            if (input.action === 'compare') sim.compared = true
            else if (input.action === 'activate' && sim.compared) { sim.migrated = true; sim.version++ }
            else if (input.action === 'grant' && sim.migrated) sim.allowed = true
            else errors.push('unexpected catalog action')
            return json({message:'模拟操作已完成。'})
        }
        if (!sim.allowed || input.volumeMl !== 300 || !/^[a-f0-9-]{36}$/.test(input.operationId)) errors.push('bad direct write')
        sim.writes++
        sim.volume = input.volumeMl
        return json({status:'updated',message:'已回读预设 300 毫升，未出水。'})
    }
    if (catalog) return json({
        devices:[{ ...water, id:'00000000-1111-4222-8333-444444444444',haDeviceId:'0123456789abcdef0123456789abcdef',
            capabilities:['read','control','video','diagnostics','automation'].map((kind,i)=>({
                kind,entityCount:i < 2 ? 2 : 0,source:i < 2 ? (sim.migrated ? 'mixed' : 'ha') : 'none',
            })),
            pilot:{id:pilotId,version:sim.version,mode:sim.migrated?'direct':'ha',configured:true,eligible:true,
                granted:sim.allowed,canActivate:sim.compared,matched:sim.compared ? 1 : 0,mismatched:0,
                lastCheckedAt:sim.compared ? ts() : null,unresolved:false},
        }],
        history:{owners:2,rows:35,linked:12,references:13,conflicts:1,unresolved:1,ambiguous:0,invalid:0,
            pendingApprovals:0,legacySchedules:0},
    })
    if (!url.searchParams.has('id')) return json({devices:sim.allowed ? [{...water,id:pilotId,version:sim.version,canWrite:true}] : []})
    if (!sim.allowed || url.searchParams.get('id') !== pilotId) return json({error:'授权失效'},403)
    sim.reads++
    const reading = {options:[200,300],volumeMl:sim.volume,reportedAt:null,syncedAt:ts()}
    if (sim.holdReading) { sim.releaseReading = () => json(reading); return }
    return json(reading)
}
const app = http.createServer(async (req,res) => {
    const url = new URL(req.url,'http://127.0.0.1/')
    const p = url.pathname
    if (!p.startsWith('/api/')) {
        const name = p === '/' ? '/index.html' : p
        const type = mime[path.extname(name)]
        if (!type || !/^\/[a-zA-Z\d.-]+$/.test(name) || !fs.existsSync(path.join(base,name))) {
            errors.push('Static '+p)
            res.writeHead(404).end()
            return
        }
        res.writeHead(200,{'content-type': type})
        res.end(fs.readFileSync(path.join(base,name)))
        return
    }
    sim.calls[p] = (sim.calls[p]||0)+1
    const json = (obj, status=200) => {
        res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'})
        res.end(JSON.stringify(obj))
    }
    const sessionStamp=sim.stamp
    if (p==='/api/session') {
        if (sim.badSession) return json({error:'模拟恢复网络失败'},503)
        const trusted = sim.trusted ? {trusted:{days:30,deviceAuth:sim.denied?'reconnect':'active',restored:true}} : {}
        return json(sim.auth ? {authenticated:true,dashboardVersion:3,sessionStamp,...trusted,...(testCatalog && {catalog:true}),agentConfigured:true,agentModel:'测试模型',
            ...(testVoice && {asrConfigured:true,ttsConfigured:true,omniDefaultVoice:'Sunny',omniVoices:[
                {id:'Sunny',name:'四川晴儿',style:'四川话',group:'方言'},
                {id:'Cherry',name:'芊悦',style:'自然',group:'普通话'},
            ]}),
            persona:{name:'模拟管家',greeting:'这里是离线测试。'},voiceConfigured:false,omniConfigured:false,visionConfigured:false} :
            {authenticated:false,...trusted})
    }
    if (testCatalog && ['/api/direct','/api/catalog'].includes(p)) return pilotApi(req,url,json)
    if (p==='/api/events') {
        res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'})
        res.write('retry: 200\n\n')
        clients.add(res)
        res.on('close',()=>clients.delete(res))
        emit('ready',{sessionStamp},res)
        return
    }
    if (p==='/api/devices') {
        if (sim.haDown) return json({error:'模拟 HA 暂不可用'},503)
        if (sim.hold) {
            const held=snapshot()
            return sim.release=()=>json(held)
        }
        return sim.denied ? json({error:'模拟拒绝'},424) : json(snapshot())
    }
    if (p==='/api/system/status') return json({
        started:ts(), batch:'mock', mode:'hybrid', cpuPercent:1, rssMiB:128, timings:{first_devices:{samples:1,p50:10,p95:10,failed:0}},events:[],
        patrol:{configured:false},login:{mode:sim.trusted?'enabled':'disabled',noCookie:0,otherOrigin:0,expired:0,idle:0,unknownOrRestart:0,resumed:0,haRejected:0},
        devices:{mode:'events',source:'live',activeViews:1,liveViews:1,lastSyncedAt:ts(),coalesced:0,cacheHits:0,fullReads:1,permissionChecks:1,subscriptionFailures:0,reconnects:0,
            inventory:{devices:1,entities:1,controllable:0,unavailable:0,cameras:0,scripts:0,scenes:0}},
        rules:{schedules:0,confirmations:0,unbound:0,audits:0,used:0},
        controls:{duplicates:0,uncertain:0,unfinishedAtStartup:0},media:{calls:0}
    })
    if (p==='/api/camera-settings') {
        if(req.method==='POST') {
            let raw=''
            for await(const chunk of req) raw+=chunk
            const body=JSON.parse(raw)
            if(body.sessionStamp!==sessionStamp || body.entityId!=='camera.mock') errors.push('invalid camera settings change')
            sim.mode=body.mode
        }
        return json({cameras:[{entityId:'camera.mock',label:'模拟摄像头',mode:sim.mode,viewers:0,decoding:false}],idleSeconds:20,limit:1})
    }
    if (p==='/api/trusted/list') return json({memberId:'fake-member',bindings:[]})
    if (p==='/api/logout') { sim.auth=false; return json({ok:true}) }
    if (!['/api/chat/history','/api/actions/pending','/api/plugins','/api/skills','/api/patrol','/api/proactive','/api/system/timings','/api/schedules','/api/memories','/api/capabilities'].includes(p)) {
        errors.push('unexpected API '+p)
        return json({error:'unmocked'},404)
    }
    return json({sessionStamp,events:[],pending:[],plugins:[],schedules:[],skills:[],turns:[],tools:[],cli:[],memories:[],memberAvailable:true,
        suggestions:[],frequency:'off',snapshotAvailable:true,generatedAt:ts()})
})
async function run(browser,origin,mobile,auth,trusted) {
    reset(auth,trusted)
    const label = [mobile?'mobile':'desktop',auth?'member':'guest',trusted?'trust':'basic'].join(' ')
    const context = await browser.newContext({locale:'zh-CN',isMobile:mobile,hasTouch:mobile,viewport:mobile?(extra?{width:320,height:568}:{width:390,height:844}):{width:1440,height:900}})
    await context.route('**/*',route=>new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    const page=await context.newPage()
    if (extra) await page.clock.install()
    page.setDefaultTimeout(3500)
    page.on('pageerror',e=>errors.push(label+' '+e.stack))
    page.on('console',e=>{if(e.type()==='error') console.log(label,'console error',e.text())})
    const check = async (sel,value) => page.locator(sel).filter({hasText:value}).first().waitFor()
    const click = async sel => page.locator(sel).click()
    async function bounds(sel) {
        const overflow=await page.locator(sel).evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth))
        if (overflow > 2) errors.push(label+' '+sel+' horizontal overflow '+overflow)
    }
    const navigate = async (hash) => {
        await click('.nav-link[href="#'+hash+'"]')
        await page.locator('.workspace[data-page="'+hash+'"]').waitFor()
        await bounds('.workspace')
    }
    const waitCalls=async (p,count)=>{
        for(let n=0;n<60&&!(sim.calls[p]>=count);n++) await page.waitForTimeout(25)
        assert.ok(sim.calls[p]>=count,'missing calls '+p)
    }
    try {
        await page.goto(origin+'/')
        if (!auth) {
            await check(mobile?'.mobile-connect':'#sign-in','连接 Home Assistant')
            assert.equal(await page.locator('#sign-in').getAttribute('href'),'/auth/login')
            assert.equal(sim.calls['/api/devices'],undefined)
            assert.equal(sim.calls['/api/events'],undefined)
            if (trusted) {
                await click('#trusted-entry')
                await check('#trusted-dialog','使用 Home Assistant 登录')
                await bounds('#trusted-dialog')
            } else assert.equal(await page.locator('#trusted-entry').count(),0)
            await bounds('.workspace')
            return
        }
        await check('.device-card','关闭')
        await waitCalls('/api/events',1)
        assert.equal(sim.calls['/api/devices'],1)
        await page.waitForFunction(()=>!!navigator.serviceWorker.controller)
        sim.state='on'
        sim.rev++
        const {devices,...change}=snapshot()
        emit('devices_changed',{...change,previousRevision:1,upserts:devices,removed:[]})
        await check('.device-card','开启')
        if (extra) {
            await page.clock.fastForward(31000)
            await page.waitForTimeout(80)
        }
        assert.equal(sim.calls['/api/devices'],1,'SSE delta reread!')
        if (trusted) {
            await click('#trusted-entry')
            await check('#trusted-dialog','我的可信设备')
            await bounds('#trusted-dialog')
            await click('#trusted-dialog header button')
        }
        await navigate('agent')
        await click('#chat-settings-open')
        await bounds('#chat-settings')
        await click('#system-open')
        await check('#system-panel','实时更新')
        await check('#system-panel','本账号设备 / 实体')
        assert.doesNotMatch(await page.locator('#system-panel').innerText(),/undefined|NaN/)
        await check('#camera-settings','模拟摄像头')
        await bounds('#system-dialog')
        await page.locator('#camera-settings select').selectOption('smart')
        await click('#camera-settings button')
        await check('#camera-settings','设置已保存')
        assert.equal(sim.mode,'smart')
        await click('#system-refresh')
        await check('#camera-settings','模拟摄像头')
        assert.equal(await page.locator('#camera-settings select').inputValue(),'smart')
        await click('#system-dialog form button')
        await navigate('memory')
        await check('#memory-status','共 0 条')
        await navigate('capabilities')
        await waitCalls('/api/capabilities',1)
        await navigate('devices')
        await check('.device-card','开启')
        await waitCalls('/api/devices',2)
        sim.rev+=2
        sim.state='off'
        emit('devices_changed',{epoch:sim.epoch,previousRevision:3,revision:4,upserts:[],removed:[]})
        await check('.device-card','关闭')
        assert.equal(sim.calls['/api/devices'],3,'revision gap fetch count')
        if (extra) {
            sim.hold=true
            await click('#refresh')
            await waitCalls('/api/devices',4)
        }
        sim.denied=true
        emit('devices_reset',{reason:'denied'})
        emit('source_status',{sourceStatus:'denied'})
        await check('#device-error','设备权限需要重新验证')
        if (trusted) await check('#trusted-entry', '恢复设备授权')
        if (extra) {
            sim.hold=false
            sim.release()
            await page.locator('#refresh:enabled').waitFor()
        }
        assert.equal(await page.locator('.device-card').count(),0)
        await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})))
        await page.locator('#resume-check').waitFor()
        sim.denied=false
        sim.badSession=extra
        await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})))
        if (extra) {
            await check('#resume-status','暂时无法核对登录')
            sim.badSession=false
            await click('#resume-retry')
        }
        await check('.device-card','关闭')
        await page.locator('#resume-check').waitFor({state:'hidden'})
        if (extra) {
            const calls=sim.calls['/api/devices']
            sim.rev++
            sim.state='on'
            for(const res of clients) res.end()
            await waitCalls('/api/events',2)
            await check('.device-card','开启')
            assert.equal(sim.calls['/api/devices'],calls+1,'SSE reconnect duplicate reads')
        }
        sim.stamp='mock-b'
        sim.epoch='next'
        sim.name='另一位模拟用户的灯'
        await page.evaluate(()=>window.dispatchEvent(new Event('online')))
        await check('.device-card',sim.name)
        assert.ok(!(await page.locator('body').textContent()).includes('模拟台灯'))
        sim.auth=false
        await page.evaluate(()=>window.dispatchEvent(new Event('online')))
        await check(mobile?'.mobile-connect':'#sign-in','连接 Home Assistant')
        assert.equal(await page.locator('.device-card').count(),0)
        const cached=await page.evaluate(async()=> {
            const names=await caches.keys()
            return (await Promise.all(names.map(async key=>(await (await caches.open(key)).keys()).map(r=>new URL(r.url).pathname)))).flat()
        })
        assert.ok(cached.includes('/offline.html'))
        assert.ok(cached.every(name=>/^(\/(icon-(192|512)\.png|manifest\.webmanifest|offline\.html|[a-z-]+\.css))$/.test(name)))
        await context.setOffline(true)
        await page.reload()
        await check('h1','暂时连不上家中的管家')
        assert.ok(!(await page.locator('body').textContent()).includes('模拟'))
    } catch(e) {
        console.error('FAIL',label,e.message,(await page.locator('body').innerText().catch(()=>'' )).slice(0,520))
        process.exitCode=1
    } finally {
        console.log(label, 'device requests', sim.calls['/api/devices'] || 0)
        await context.close()
        for (const res of clients) res.end()
        clients.clear()
    }
}
async function runChildActivity(browser, origin, width) {
    reset(true, false)
    const context = await browser.newContext({locale:'zh-CN', serviceWorkers:'block', isMobile:width<900,
        hasTouch:width<900, viewport:{width,height:width === 320 ? 568 : 840}})
    const page=await context.newPage()
    page.setDefaultTimeout(5000)
    page.on('pageerror',e=>errors.push(e.message))
    const status = {mode:'ask-auto', minutes:5, configured:true, enabled:false, last:null, sessionStamp:sim.stamp}
    const messages = []
    await context.route('**/*', async route => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.origin !== origin) return route.abort()
        if (url.pathname === '/api/session') {
            const base = await (await route.fetch()).json()
            return route.fulfill({json:{...base,visionConfigured:true,tplinkCamera:true,childActivity:status}})
        }
        if (url.pathname === '/api/direct/tplink/activity') {
            if (req.method() === 'POST') {
                const body = req.postDataJSON()
                assert.equal(body.sessionStamp, sim.stamp)
                if (body.enabled) assert.equal(body.confirmed, true)
                status.enabled = body.enabled
                status.last = null
            }
            return route.fulfill({json:status})
        }
        if (url.pathname === '/api/chat') {
            messages.push(req.postDataJSON().message)
            return route.fulfill({json:{answer:'小朋友在搭积木。',tools:['inspect_camera'],cameraLabel:'TP-LINK 双摄 · 小朋友'}})
        }
        return route.continue()
    })
    try {
        await page.goto(origin+'/#devices')
        await page.locator('#tplink-camera-toggle:enabled').waitFor()
        assert.equal(await page.locator('#tplink-camera-view input').count(),0)
        await page.click('#child-toggle')
        await page.locator('#child-consent-copy').filter({hasText:'千问'}).waitFor()
        assert.equal(status.enabled, false)
        await page.click('#child-confirm')
        await page.locator('#child-toggle').filter({hasText:'停止'}).waitFor()
        const overflow = () => page.evaluate(()=>document.documentElement.scrollWidth - innerWidth)
        assert.ok(await overflow() <= 2, 'device overflow at '+width)
        await page.click('#child-ask')
        await page.locator('.camera-answer').filter({hasText:'小朋友在搭积木'}).waitFor()
        assert.deepEqual(messages,['小朋友现在在干嘛？'])
        assert.ok(clients.size)
        status.last = {at:ts(),text:'小朋友在翻书。',error:false}
        emit('child_activity', status)
        await page.locator('#child-chat-text').filter({hasText:status.last.text}).waitFor()
        assert.ok(await overflow() <= 2, 'chat overflow at '+width)
        await page.click('#child-stop')
        await page.locator('#child-stop').waitFor({state:'hidden'})
        assert.equal(status.enabled,false)
        assert.doesNotMatch(await page.innerText('#child-chat-text'),/翻书/)
        console.log('OK mock child activity',width)
    } finally { await context.close() }
}

async function runCatalog(browser, origin, width) {
    reset(true,true)
    Object.assign(sim, {version:1, actions:[], reads:0, writes:0, volume:200, allowed:false, migrated:false, compared:false})
    const context = await browser.newContext({locale:'zh-CN', isMobile:true, hasTouch:true,
        viewport:{width, height:width === 320 ? 568 : 844}})
    await context.route('**/*', route=>new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    page.on('pageerror', error=>errors.push('catalog '+width+' '+error.stack))
    let confirm = true
    page.on('dialog', dialog=>confirm ? dialog.accept() : dialog.dismiss())
    const catalog = page.locator('#device-catalog')
    const board = page.locator('#direct-devices')
    const check = (root,text) => root.getByText(text).first().waitFor()
    const press = (root,name) => root.getByRole('button',{name,exact:true}).click()
    const nav = hash => page.locator('.nav-link[href="#'+hash+'"]').click()
    async function checkLayout(selector, name) {
        const overflow = await page.locator(selector).evaluateAll(elements => {
            const result = []
            for (const el of [document.documentElement, ...elements]) {
                if (!el.clientWidth || !el.clientHeight) continue
                const rect = el.getBoundingClientRect()
                if (el.scrollWidth-el.clientWidth > 2 || rect.left < -2 || rect.right > innerWidth+2) {
                    result.push([el.id || el.className || el.tagName, rect.left, rect.right, el.scrollWidth, el.clientWidth])
                }
            }
            return result
        })
        assert.deepEqual(overflow, [], name+' overflow at '+width+'px '+JSON.stringify(overflow))
        if (process.env.V35_CAPTURE === '1') {
            const dir = path.join(__dirname,'..','output','v3.5-catalog')
            fs.mkdirSync(dir, {recursive:true})
            await page.screenshot({path:path.join(dir,name+'-'+width+'.png'), animations:'disabled'})
        }
    }
    const adminLayout = '#system-dialog,#device-catalog,#device-catalog details,#device-catalog :is(button,.pilot,label,summary)'
    const directLayout = '#devices,#direct-devices,#direct-devices :is(article,button,select,.catalog-actions)'
    try {
        await page.goto(origin+'/')
        await page.locator('.device-card').waitFor()
        await nav('agent')
        await page.locator('#chat-settings-open').click()
        await page.locator('#system-open').click()
        await press(catalog,'打开设备目录')
        await catalog.getByText('模拟厨房',{exact:false}).click()
        assert.equal(await catalog.locator('dt').count(),5)
        await catalog.locator('details[open]').evaluate(el=>{
            const dialog = el.closest('dialog')
            dialog.scrollTop += el.getBoundingClientRect().top - dialog.querySelector('header').getBoundingClientRect().bottom
        })
        await checkLayout(adminLayout,'sources')
        assert.equal(await catalog.getByText('切换到直连').count(),0)
        await press(catalog,'只读对照')
        const checkbox = catalog.getByRole('checkbox')
        await checkbox.waitFor()
        assert.ok(await catalog.getByRole('button',{name:'切换到直连'}).isDisabled())
        await checkbox.check()
        await catalog.locator('.pilot').evaluate(el=>el.scrollIntoView({block:'start'}))
        await checkLayout(adminLayout, 'mapping')
        await press(catalog,'切换到直连')
        await press(catalog,'授权本人直连')
        await check(catalog,'撤销全部授权')
        assert.deepEqual(sim.actions,['compare','activate','grant'])
        assert.equal(sim.reads,0)
        await catalog.locator('.pilot').evaluate(el=>el.scrollIntoView({block:'start'}))
        await checkLayout(adminLayout,'grant')
        await page.locator('#system-dialog form button').click()
        await page.waitForFunction(()=>document.getElementById('device-catalog').hidden)
        assert.equal(await catalog.textContent(),'')
        sim.haDown = true
        await nav('devices')
        await page.locator('#refresh').click()
        await check(page.locator('#device-error'),'模拟 HA 暂不可用')
        await press(board,'读取预设')
        await check(board,'直连预设 200 毫升')
        await board.locator('select').selectOption('300')
        await checkLayout(directLayout,'preset')
        confirm = false
        await press(board,'修改预设')
        assert.equal(sim.writes,0)
        confirm = true
        await press(board,'修改预设')
        await check(board,'已回读预设 300 毫升')
        assert.deepEqual([sim.reads,sim.writes],[1,1])
        await checkLayout(directLayout,'readback')
        sim.holdReading = true
        await press(board,'重新读取')
        for (let i=0; i<60 && !sim.releaseReading; i++) await page.waitForTimeout(25)
        assert.ok(sim.releaseReading)
        await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})))
        await page.locator('#resume-check').waitFor()
        assert.equal(await board.textContent(),'')
        sim.releaseReading()
        sim.badSession = true
        await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})))
        await check(page.locator('#resume-status'),'暂时无法核对登录')
        assert.equal(await board.textContent(),'')
        await checkLayout('#resume-check,#resume-status,#resume-retry','cover')
        sim.badSession = false
        sim.holdReading = false
        await page.locator('#resume-retry').click()
        await check(board,'读取预设')
        assert.doesNotMatch(await board.textContent(),/300/)
        assert.deepEqual([sim.reads,sim.writes],[2,1])
        sim.stamp = 'mock-b'
        sim.allowed = false
        sim.haDown = false
        sim.name = '另一名成员的灯'
        await page.evaluate(()=>window.dispatchEvent(new Event('online')))
        await check(page.locator('.device-card'),sim.name)
        assert.equal(await board.textContent(),'')
        assert.doesNotMatch(await page.locator('body').textContent(),/模拟厨房|已回读预设/)
        console.log('OK catalog '+width+'px, migration, HA offline read/write, resume, account switch')
    } finally {
        await context.close()
        for (const res of clients) res.end()
        clients.clear()
    }
}
// CHAT_HISTORY=1 holds individual replies so the startup races are reproducible.
async function runHistory(browser, origin) {
    reset(true, true)
    const context = await browser.newContext({
        locale:'zh-CN', isMobile:true, hasTouch:true, serviceWorkers:'block', viewport:{width:390,height:844},
    })
    sim.turns = []
    function exchange(message, answer) {
        for (const [role, content] of [['user',message], ['assistant',answer]]) {
            sim.turns.push({id:sim.turns.length + 1, role, content, tools:[], createdAt:ts()})
        }
    }
    exchange('上一次的模拟问题', '上一次的模拟回答')
    const skills = Promise.withResolvers()
    const history = Promise.withResolvers()
    const earlierPage = Promise.withResolvers()
    const requested = []
    let archiveRevision
    let holdEarlier = false
    let holdHistory = false
    let failed = false
    try {
        await context.route('**/*', async route => {
            const req = route.request()
            const url = new URL(req.url())
            if (url.origin !== origin) return route.abort()
            if (url.pathname === '/api/skills') await skills.promise
            if (!['/api/chat/history','/api/chat'].includes(url.pathname)) return route.continue()
            const sessionStamp = sim.stamp
            if (req.headers()['x-dashboard-session'] !== sessionStamp) return route.fulfill({status:401,json:{}})
            if (url.pathname === '/api/chat') {
                const input = req.postDataJSON()
                if (input.sessionStamp !== sessionStamp) return route.fulfill({status:401,json:{}})
                if (input.message === '看看模拟画面') return route.fulfill({json:{answer:'临时看图结果', tools:['inspect_camera']}})
                const answer = sim.changed ? '已更新模拟记录' : '这一轮的新回答'
                exchange(input.message, answer)
                const turnIds = sim.turns.slice(-2).map(turn => turn.id)
                return route.fulfill({json:{answer, tools:[], turnIds, historyChanged:!!sim.changed}})
            }
            const before = Number(url.searchParams.get('before'))
            if (before) requested.push(before)
            if (failed) return route.fulfill({status:503,json:{error:'模拟历史加载失败'}})
            const rows = sim.turns.filter(turn => !before || turn.id < before)
            const turns = rows.slice(-50)
            const pagination = archiveRevision ? {revision:archiveRevision, hasMore:rows.length>turns.length} : {}
            if (before && holdEarlier) await earlierPage.promise
            if (holdHistory) {
                holdHistory = false
                await history.promise
            }
            return route.fulfill({json:{sessionStamp:sim.historyStamp ?? sessionStamp, memberAvailable:true, turns, ...pagination}})
        })
        const page = await context.newPage()
        page.setDefaultTimeout(5000)
        page.on('pageerror', e => errors.push(e.stack))
        const answers = page.locator('#thread .chat-answer')
        async function checkTurns() {
            await page.getByText(sim.turns.at(-1).content,{exact:true}).waitFor()
            assert.deepEqual(await answers.allTextContents(), sim.turns.map(turn => turn.content))
        }
        const skillsRequest = page.waitForRequest(origin + '/api/skills')
        await page.goto(origin + '/#agent')
        await skillsRequest
        await checkTurns()
        skills.resolve()
        await page.reload()
        await checkTurns()

        // The stale snapshot excludes the exchange sent during startup.
        holdHistory = true
        const firstRequest = page.waitForRequest(origin + '/api/chat/history')
        await page.reload()
        await firstRequest
        await page.fill('#message', '历史还没显示时发出的消息')
        await page.click('#send-message')
        await page.getByText('这一轮的新回答',{exact:true}).waitFor()
        history.resolve()
        await page.getByText('上一次的模拟回答',{exact:true}).waitFor()
        await checkTurns()
        assert.equal(sim.turns.length, 4)

        exchange('另一设备的模拟问题', '另一设备的模拟回答')
        await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})))
        await page.locator('#resume-check').waitFor()
        await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})))
        await page.locator('#resume-check').waitFor({state:'hidden'})
        await checkTurns()

        failed = true
        await page.evaluate(()=>window.dispatchEvent(new Event('online')))
        const retry = page.locator('#history-retry')
        await retry.waitFor()
        await checkTurns()
        failed = false
        exchange('网络恢复后的模拟问题', '网络恢复后的模拟回答')
        await retry.click()
        await retry.waitFor({state:'hidden'})
        await checkTurns()

        // A correction can invalidate earlier turns. If reloading fails, the
        // fallback reply must merge by its saved id when the user retries.
        sim.changed = true
        failed = true
        await page.fill('#message', '这次请更正模拟记录')
        await page.click('#send-message')
        await retry.waitFor()
        await page.getByText('已更新模拟记录',{exact:true}).waitFor()
        failed = false
        await retry.click()
        await retry.waitFor({state:'hidden'})
        await checkTurns()

        // Camera replies stay in chronological order within the current page,
        // but never return in the account's persisted history after a reload.
        await page.fill('#message', '看看模拟画面')
        await page.click('#send-message')
        await page.getByText('临时看图结果',{exact:true}).waitFor()
        const visible = await answers.allTextContents()
        await page.click('.nav-link[href="#devices"]')
        await page.locator('.workspace[data-page="devices"]').waitFor()
        exchange('模拟新消息', '模拟新回复')
        await page.click('.nav-link[href="#agent"]')
        await page.getByText('模拟新回复',{exact:true}).waitFor()
        assert.deepEqual(await answers.allTextContents(), [...visible, '模拟新消息', '模拟新回复'])
        await page.reload()
        await checkTurns()

        // Page through an archive with repeated text. Sync the latest page
        // after another device writes, then send while the oldest page loads.
        sim.changed = false
        archiveRevision = '0.0'
        sim.turns = []
        for (let i = 1; i <= 63; i++) exchange('模拟重复问题', '模拟回答 ' + i)
        await page.reload()
        const earlier = page.locator('#history-earlier')
        const toTop = () => page.locator('#thread').evaluate(thread => {thread.scrollTop = 0})
        const bubble = id => page.locator('[data-turn-id="' + id + '"]')
        await earlier.waitFor()
        assert.deepEqual(await answers.allTextContents(), sim.turns.slice(-50).map(turn => turn.content))
        await toTop()
        failed = true
        await earlier.click()
        await page.getByRole('button', {name:/加载更早.*重试/}).waitFor()
        assert.equal(await answers.count(), 50)
        failed = false
        const anchor = (await bubble(77).boundingBox()).y
        await earlier.click()
        await bubble(27).waitFor()
        assert.ok(Math.abs((await bubble(77).boundingBox()).y - anchor) <= 2)
        exchange('模拟新问题', '从另一台设备同步')
        await page.evaluate(()=>window.dispatchEvent(new Event('online')))
        await bubble(128).waitFor()
        assert.deepEqual(await answers.allTextContents(), sim.turns.slice(26).map(turn => turn.content))
        assert.ok(Math.abs((await bubble(77).boundingBox()).y - anchor) <= 2)
        await toTop()
        holdEarlier = true
        const lastPage = page.waitForRequest(origin + '/api/chat/history?before=27')
        await earlier.click()
        await lastPage
        await page.fill('#message', '加载更早记录时发送')
        await page.click('#send-message')
        await bubble(130).waitFor()
        earlierPage.resolve()
        await earlier.waitFor({state:'hidden'})
        await checkTurns()
        assert.deepEqual(requested, [77, 77, 27])
        await page.click('.nav-link[href="#devices"]')
        await page.locator('.workspace[data-page="devices"]').waitFor()
        exchange('切回对话时的新消息', '已同步全部对话')
        await page.click('.nav-link[href="#agent"]')
        await checkTurns()
        assert.equal(await earlier.isVisible(), false)

        // Dropping a turn invalidates already-loaded pages. Changes detected
        // on a pagination request must also refresh the visible latest page.
        archiveRevision = '1.0'
        sim.turns.splice(-4)
        await page.evaluate(()=>window.dispatchEvent(new Event('online')))
        await earlier.waitFor()
        assert.deepEqual(await answers.allTextContents(), sim.turns.slice(-50).map(turn => turn.content))
        archiveRevision = '2.0'
        sim.turns.splice(-2)
        await earlier.click()
        await bubble(128).waitFor({state:'detached'})
        await bubble(126).waitFor()
        assert.deepEqual(await answers.allTextContents(), sim.turns.slice(-50).map(turn => turn.content))

        sim.historyStamp = 'mock-b'
        sim.turns = []
        exchange('另一账号的模拟问题', '另一账号的模拟回答')
        await page.evaluate(()=>window.dispatchEvent(new Event('online')))
        await page.locator('#agent:not(.connected)').waitFor({state:'attached'})
        assert.equal(await answers.count(), 0)
        console.log('OK mobile chat history, delayed skills, reload, early send, resume, retry, pagination, revision, login isolation')
    } finally {
        skills.resolve()
        history.resolve()
        earlierPage.resolve()
        await context.close()
        for (const client of clients) client.end()
        clients.clear()
    }
}

// CHAT_VOICE=1 uses Chromium's synthetic media device, the real audio worklet,
// and mocked recognition/chat/synthesis. No home or cloud services are contacted.
async function runVoice(browser, origin, width) {
    reset(true, false)
    const mobile = width < 900
    const context = await browser.newContext({
        locale:'zh-CN', isMobile:mobile, hasTouch:mobile, serviceWorkers:'block',
        viewport:{width, height:width === 320 ? 568 : 840},
    })
    const chats = [], speech = [], uploads = []
    try {
        await context.route('**/*', async route => {
            const request = route.request()
            const url = new URL(request.url())
            if (url.origin !== origin) return route.abort()
            if (request.method() !== 'POST') return route.continue()
            const stamp = request.headers()['x-dashboard-session']
            if (url.pathname === '/api/voice/recognize') {
                const pcm = request.postDataBuffer()
                uploads.push({stamp, type:request.headers()['content-type'], bytes:pcm.length, audible:pcm.some(byte=>byte!==0)})
                return route.fulfill({json:{text:'再说一遍'}})
            }
            if (url.pathname === '/api/chat') {
                const input = request.postDataJSON()
                chats.push(input)
                const reply = {answer:'第' + chats.length + '条回复', ...(input.speak && {speechId:'ticket-' + chats.length})}
                if (!input.thinking) return route.fulfill({json:reply})
                const lines = [{type:'reasoning',text:'模拟思考'}, {type:'result',...reply}]
                return route.fulfill({contentType:'application/x-ndjson',body:lines.map(x=>JSON.stringify(x)).join('\n')+'\n'})
            }
            if (url.pathname === '/api/voice/synthesize') {
                speech.push(request.postDataJSON())
                return route.fulfill({contentType:'audio/pcm;rate=24000;channels=1',body:Buffer.alloc(96000)})
            }
            return route.continue()
        })
        const page = await context.newPage()
        page.setDefaultTimeout(5000)
        page.on('pageerror', e => errors.push(e.stack))
        page.on('websocket', () => errors.push('unexpected call socket'))
        await page.goto(origin + '/#agent')
        const mic = page.locator('#voice-mic')
        const toggle = page.locator('#voice-auto')
        const input = page.locator('#message')
        const stop = page.locator('#speech-stop')
        await toggle.waitFor()
        assert.equal(await toggle.isChecked(), false)
        assert.equal(await page.locator('#call-open,#omni-bar').count(), 0)
        if (process.env.CHAT_VOICE_SCREENSHOTS === '1') {
            await page.locator('#chat-dock').screenshot({path:'tmp/voice-composer-'+width+'.png'})
        }
        await input.fill('第一条')
        await page.click('#send-message')
        await page.getByText('第1条回复',{exact:true}).waitFor()
        assert.deepEqual(chats[0], {message:'第一条',thinking:false,speak:false,sessionStamp:sim.stamp})
        assert.equal(speech.length,0)
        await page.click('#omni-choose')
        await page.fill('#omni-search','芊悦')
        await page.locator('.omni-pick').click()
        assert.equal(await page.innerText('#omni-voice-name'),'芊悦')
        await toggle.check()
        await page.click('#chat-settings-open')
        await page.locator('#chat-settings .thinking-switch').click()
        await page.click('#chat-settings-close')
        await input.fill('保留这条草稿')
        const touch = mobile ? await context.newCDPSession(page) : null
        const release = () => touch ? touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]}) : page.mouse.up()
        const hold = async pendingMic => {
            const box = await mic.boundingBox()
            const x = box.x + box.width/2, y = box.y + box.height/2
            if (touch) await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]})
            else {
                await page.mouse.move(x,y)
                await page.mouse.down()
            }
            if (pendingMic) {
                await page.locator('#voice-status').filter({hasText:'准备'}).waitFor()
                await page.waitForTimeout(700)
                // Mobile long-press menus can end the pointer stream while
                // Chromium's real touch contact is still down.
                const cancelledMenu = await pendingMic.evaluate(({button,pointer,grant}) => {
                    if (pointer?.pointerType !== 'touch' || !grant) throw new Error('Expected a held touch with pending microphone access')
                    for (const type of ['pointercancel','lostpointercapture']) {
                        button.dispatchEvent(new PointerEvent(type,pointer))
                    }
                    // A synthetic pointercancel does not stop Chromium from
                    // generating pointerup. Only the real touchend should submit.
                    window.addEventListener('pointerup', event => {
                        if (event.pointerId === pointer.pointerId) event.stopImmediatePropagation()
                    },{capture:true,once:true})
                    return !button.dispatchEvent(new PointerEvent('contextmenu',{...pointer,cancelable:true}))
                })
                assert.ok(cancelledMenu,'long-press menu was not suppressed')
                assert.equal(await mic.getAttribute('aria-pressed'),'true','pointer cancellation ended a held touch during microphone setup')
                await page.waitForTimeout(350)
                assert.match(await page.innerText('#voice-status'),/准备/)
                assert.equal(uploads.length,0)
                await pendingMic.evaluate(state=>state.grant())
            }
            await page.locator('#voice-status').filter({hasText:'录音中'}).waitFor()
            return {x,y}
        }
        const point = await hold()
        if (touch) await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:point.x,y:point.y-70}]})
        else await page.mouse.move(point.x,point.y-70)
        await release()
        await page.locator('#voice-status').filter({hasText:'已取消'}).waitFor()
        let pendingMic
        if (touch) {
            await hold()
            await page.waitForTimeout(500)
            await touch.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]})
            await page.locator('#voice-mic[aria-pressed="false"]:enabled').waitFor()
            assert.equal(uploads.length,0,'touchcancel uploaded audio')

            // Delay exactly one permission result. The gate prevents a slow
            // test machine from finishing setup before we dispatch the events.
            pendingMic = await mic.evaluateHandle(button => {
                const state = {button}
                button.addEventListener('pointerdown', ({pointerType,pointerId,isPrimary,clientX,clientY}) => {
                    state.pointer = {pointerType,pointerId,isPrimary,clientX,clientY,bubbles:true}
                },{once:true,capture:true})
                const media = navigator.mediaDevices
                const original = media.getUserMedia
                media.getUserMedia = async constraints => {
                    media.getUserMedia = original
                    await new Promise(resolve=>{state.grant=resolve})
                    const stream = await original.call(media,constraints)
                    state.track = stream.getAudioTracks()[0]
                    return stream
                }
                return state
            })
        }
        await hold(pendingMic)
        // The simulated microphone emits a periodic tone with silent gaps.
        await page.waitForTimeout(1600)
        assert.equal(await mic.getAttribute('aria-pressed'),'true')
        assert.match(await page.innerText('#voice-status'),/录音中/)
        if (pendingMic) assert.equal(await pendingMic.evaluate(state=>state.track.readyState),'live')
        assert.equal(uploads.length,0)
        assert.equal(chats.length,1)
        assert.equal(speech.length,0)
        const synthesized = page.waitForResponse('**/api/voice/synthesize')
        await release()
        await synthesized
        if (pendingMic) {
            assert.equal(await pendingMic.evaluate(state=>state.track.readyState),'ended')
            await pendingMic.dispose()
        }
        await page.getByText('第2条回复',{exact:true}).waitFor()
        await stop.waitFor()
        assert.equal(uploads.length,1)
        assert.equal(uploads[0].stamp,sim.stamp)
        assert.equal(uploads[0].type,'audio/pcm;rate=16000;channels=1')
        assert.ok(uploads[0].bytes>=8000)
        assert.ok(uploads[0].audible,'fake audio never arrived at the recorder')
        assert.equal(await input.inputValue(),'保留这条草稿')
        assert.deepEqual(chats[1],{message:'再说一遍',thinking:true,speak:true,sessionStamp:sim.stamp})
        assert.deepEqual(speech,[{speechId:'ticket-2',voice:'Cherry',sessionStamp:sim.stamp}])
        assert.ok(await page.locator('#chat-dock').evaluate(el=>el.scrollWidth <= el.clientWidth + 1))
        await toggle.uncheck()
        assert.ok(await stop.isHidden())
        await toggle.check()
        await page.click('#send-message')
        await page.getByText('第3条回复',{exact:true}).waitFor()
        await stop.waitFor()
        await page.waitForFunction(()=>document.querySelector('#speech-stop').hidden)
        assert.deepEqual(chats[2],{...chats[1],message:'保留这条草稿'})
        assert.equal(speech[1].speechId,'ticket-3')
        assert.equal(chats.length,3)
        if (process.env.CHAT_VOICE_SCREENSHOTS === '1') {
            await page.locator('#agent').screenshot({path:'tmp/voice-chat-'+width+'.png'})
        }
        console.log('OK chat voice '+width+'px, hold, cancel, shared chat, draft, voice selection, optional TTS')
    } finally {
        await context.close()
        for (const client of clients) client.end()
        clients.clear()
    }
}
async function main(){
    app.listen(0,'127.0.0.1')
    await once(app,'listening')
    const origin='http://127.0.0.1:'+app.address().port
    let browser
    try {
        browser=await chromium.launch({channel:'chrome',headless:true,args:[...(testVoice?['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']:[]),'--disable-background-networking','--disable-sync','--disable-component-update','--disable-default-apps','--disable-domain-reliability','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
        if (process.env.CHILD_ACTIVITY === '1') {
            for (const width of [1440,390,320]) await runChildActivity(browser,origin,width)
            assert.deepEqual(errors,[])
            return
        }
        if (testHistory) {
            await runHistory(browser,origin)
            assert.deepEqual(errors,[])
            return
        }
        if (testVoice) {
            for (const width of [1440,390,320]) await runVoice(browser,origin,width)
            assert.deepEqual(errors,[])
            return
        }
        if (testCatalog) {
            for (const width of [390,320]) await runCatalog(browser,origin,width)
            assert.deepEqual(errors,[])
            return
        }
        for (const mobile of [false,true]) {
            await run(browser,origin,mobile,false,false)
            await run(browser,origin,mobile,false,true)
            await run(browser,origin,mobile,true,false)
            await run(browser,origin,mobile,true,true)
        }
        assert.deepEqual(errors,[])
        if (!process.exitCode) console.log('OK mock-only desktop and mobile')
    } finally { await browser?.close(); app.close(); app.closeAllConnections() }
}
main().catch(e=>{console.error(e);process.exitCode=1})
