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
async function main(){
    app.listen(0,'127.0.0.1')
    await once(app,'listening')
    const origin='http://127.0.0.1:'+app.address().port
    let browser
    try {
        browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--disable-sync','--disable-component-update','--disable-default-apps','--disable-domain-reliability','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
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
