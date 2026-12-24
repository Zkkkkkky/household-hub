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
const testCall = process.env.CHAT_CALL === '1'
const testHistory = process.env.CHAT_HISTORY === '1'
// V35_CATALOG=1 exercises only the simulated migration and direct-device UI.
const testCatalog = process.env.V35_CATALOG === '1'
const pilotId = '11111111-2222-4333-8444-555555555555'
const water = { room:'模拟厨房', name:'飞利浦饮水机' }

function screenshotPath(scenario, filename) {
    const dir = path.join(__dirname, '..', 'output', 'screenshots', scenario)
    fs.mkdirSync(dir, {recursive:true})
    return path.join(dir, filename)
}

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
    if (p === '/api/direct/kudouding/original.mp4' && sim.originalRequests) {
        sim.originalRequests.push({site:req.headers['sec-fetch-site'],destination:req.headers['sec-fetch-dest'],query:url.search})
        if (!sim.original) return json({error:'模拟原画中断'},503)
        res.writeHead(200, {'content-type':'video/mp4','cache-control':'no-store','accept-ranges':'none'})
        res.write(sim.original)
        return res.end()
    }
    const feed = sim.cameraFeeds?.get(p)
    if (feed) {
        if (feed.direct && req.headers['x-dashboard-session'] !== sessionStamp) return json({error:'登录已切换'},403)
        res.writeHead(200, {'content-type':'multipart/x-mixed-replace; boundary=frame','cache-control':'no-store'})
        feed.clients.add(res)
        const timer = setInterval(() => { if (!res.writableNeedDrain) res.write(feed.frame) }, 120)
        res.once('close', () => { clearInterval(timer); feed.clients.delete(res) })
        res.write(feed.frame)
        return
    }
    if (p==='/api/session') {
        if (sim.badSession) return json({error:'模拟恢复网络失败'},503)
        const trusted = sim.trusted ? {trusted:{days:30,deviceAuth:sim.denied?'reconnect':'active',restored:true}} : {}
        return json(sim.auth ? {authenticated:true,dashboardVersion:3,sessionStamp,...trusted,...(testCatalog && {catalog:true}),agentConfigured:true,agentModel:'测试模型',
            ...((testVoice || testCall) && {asrConfigured:true,ttsConfigured:true,omniDefaultVoice:'Sunny',omniVoices:[
                {id:'Sunny',name:'四川晴儿',style:'四川话',group:'方言'},
                {id:'Cherry',name:'芊悦',style:'自然',group:'普通话'},
            ]}),
            persona:{name:'模拟管家',greeting:'这里是离线测试。'},voiceConfigured:false,omniConfigured:testVoice || testCall,visionConfigured:false} :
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
        // An authorized TV can have a custom name and may be in a different room.
        const player = (id, name, room, device_class, state) => ({
            id, name, room, manufacturer:'小米', model:'xiaomi.' + device_class + '.sample',
            entities:[{id:'media_player.' + id, domain:'media_player', name:'播放器', state, attributes:{device_class}}],
        })
        const media = [
            player('one','小米电视','客厅','tv','on'),
            player('two','大屏','卧室','tv','unavailable'),
            player('audio','音箱','客厅','speaker','on'),
        ]
        const update = (upserts, removed) => emit('devices_changed', {
            ...snapshot(), previousRevision:sim.rev, revision:++sim.rev, upserts, removed,
        })
        update(media, [])
        const filter = page.getByRole('button',{ name:'电视 2 台' })
        await filter.waitFor()
        await page.fill('#device-search','小米电视')
        assert.equal(await page.locator('.device-card').count(),2)
        await page.locator('.room-filter',{hasText:'客厅'}).click()
        assert.equal(await page.locator('.device-card').count(),1)
        await filter.click()
        assert.equal(await page.inputValue('#device-search'),'')
        assert.equal(await page.locator('.device-card').count(),2)
        await check('#card-name-two','大屏')
        await click('#card-name-two')
        await check('#device-dialog','不可用')
        update([],['two'])
        await filter.waitFor({state:'detached'})
        assert.equal(await page.locator('#device-dialog[open], #card-name-two').count(),0)
        assert.equal(await page.locator('.device-card').count(),3)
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
// Stream distinct solid-colour JPEGs from this test's loopback server.
// An actual canvas pixel and an open connection are both required for each lens.
async function runCameraDeck(browser, origin, width, android = false) {
    reset(true, false)
    const sharp = require('sharp')
    const sources = [
        ['tplink-1', '/api/direct/tplink/1/live.mjpeg', '#ff0000'],
        ['tplink-2', '/api/direct/tplink/2/live.mjpeg', '#00ff00'],
        ['home-camera', '/api/cameras/camera.mock/stream/live.mjpeg', '#0000ff'],
        ['haimababi-camera', '/api/direct/haimababi/live.mjpeg', '#ffff00'],
    ]
    const feeds = sim.cameraFeeds = new Map()
    for (const [,url,background] of sources) {
        const jpeg = await sharp({create:{width:160,height:90,channels:3,background}}).jpeg().toBuffer()
        const frame = Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' +
            jpeg.length + '\r\n\r\n'),jpeg,Buffer.from('\r\n')])
        feeds.set(url, { frame, clients:new Set(), direct:url.startsWith('/api/direct/') })
    }
    const context = await browser.newContext({locale:'zh-CN',serviceWorkers:'block',isMobile:width<900,
        ...(android && {userAgent:'Mozilla/5.0 (Linux; Android 15; wv) Mobile HouseholdAndroid/1'}),
        hasTouch:width<900,viewport:{width,height:width === 320 ? 568 : 840}})
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    page.on('pageerror', e => errors.push(e.message))
    let layout = 'tabs', ptz = true, probes = 0, haimababi = false, dualEnabled = true, homeEnabled = true
    let renamed = false, tplinkAutoplay, kudouding = false, kudoudingPtz = false, nurseryProbes = 0, remote = false
    const onvif = (primary, alias) => ({
        cameraSourceGroups:[[primary,alias]],
        entities:[primary,alias].map((id,index) => ({
            id,name:index ? 'PROFILE_002' : 'PROFILE_000',domain:'camera',state:'idle',
            compatibleVideo:true,visionCamera:true,attributes:{},controls:[],
        })),
    })
    const moves = [], nurseryMoves = []
    await context.route('**/*', async route => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.origin !== origin) return route.abort()
        if (url.pathname === '/vendor/hls.js') {
            return route.fulfill({path:require.resolve('hls.js/dist/hls.light.min.mjs'),contentType:'text/javascript'})
        }
        if (url.pathname === '/api/cameras/camera.mock/stream/master_playlist.m3u8') {
            return route.fulfill({status:502,body:''})
        }
        if (url.pathname === '/api/session') {
            const response = await route.fetch()
            if (!response.ok()) return route.fulfill({response})
            const base = await response.json()
            return route.fulfill({json:{...base,tplinkCamera:dualEnabled,tplinkAutoplay,haimababiCamera:haimababi,tplinkPtz:ptz,cameraLayout:layout,
                remote,kudoudingCamera:kudouding,kudoudingPtz,
                tplinkVision:!remote && dualEnabled, kudoudingVision:!remote && kudouding, haimababiVision:!remote && haimababi,
                ...(renamed && {tplinkCameraName:'沙发边',haimababiCameraName:'摇篮',kudoudingCameraName:'游戏区'}),
                agentCamera:ptz || kudoudingPtz?'ptz':'read',visionConfigured:true,visionMinutes:0}})
        }
        if (url.pathname === '/api/devices') {
            if (sim.haDown) return route.continue()
            const data = snapshot()
            if (!homeEnabled) return route.fulfill({json:data})
            if (renamed) {
                Object.assign(data.devices[0], {originalName:sim.name,name:'夜灯<em>北</em>'})
                data.devices.push({id:'other',room:'模拟门口',name:'酷豆丁',originalName:'门口',
                    ...onvif('camera.other','camera.other_alias')})
            }
            data.devices.push({id:'ha-camera',room:'模拟房间',name:'酷豆丁',...(renamed && {name:'游戏区',originalName:'酷豆丁'}),
                ...onvif('camera.mock','camera.mock_alias')})
            return route.fulfill({json:data})
        }
        if (url.pathname === '/api/direct/tplink/ptz' || url.pathname === '/api/direct/kudouding/ptz') {
            const nursery = url.pathname === '/api/direct/kudouding/ptz'
            assert.equal(req.headers()['x-dashboard-session'],sim.stamp)
            if (req.method() === 'GET') {
                if (nursery) nurseryProbes++
                else probes++
                return route.fulfill({json:{supported:true,method:nursery?'continuous':'relative',axes:['pan','tilt']}})
            }
            assert.equal(req.method(),'POST')
            const { action } = req.postDataJSON()
            assert.deepEqual(req.postDataJSON(), {sessionStamp:sim.stamp,action})
            if (nursery) nurseryMoves.push(action)
            else moves.push(action)
            return route.fulfill({json:{ok:true}})
        }
        return route.continue()
    })
    const check = async (tab, playing) => {
        if (tab) await page.locator('#tab-'+tab+'[aria-pressed="true"]').waitFor()
        else await page.locator('#camera-tabs').waitFor({state:'hidden'})
        const count = () => sources.map(([,url])=>feeds.get(url).clients.size)
        const expected = sources.map(([id])=>Number(playing.includes(id)))
        for (let i=0;i<80 && String(count())!==String(expected);i++) await page.waitForTimeout(30)
        assert.deepEqual(count(), expected, 'active camera connections at '+width+'px, '+tab)
        for (const [i,[id,,colour]] of sources.entries()) {
            const canvas = '#'+id+'-frame canvas'
            if (!expected[i]) {
                await page.locator(canvas).waitFor({state:'detached'})
                continue
            }
            await page.locator(canvas).waitFor()
            await page.waitForFunction(([selector,expected])=>{
                const c=document.querySelector(selector)
                if (c?.width !== 160 || c.height !== 90) return false
                const [r,g,b] = c.getContext('2d').getImageData(80,45,1,1).data
                return [r,g,b].every((value,index)=>Math.abs(value-expected[index])<25)
            },[canvas,[...Buffer.from(colour.slice(1),'hex')]])
        }
        if (expected[0] && expected[1]) {
            const [first,second] = await Promise.all(['#tplink-1-frame','#tplink-2-frame'].map(id=>page.locator(id).boundingBox()))
            assert.ok(first.x+first.width<=second.x+1 || first.y+first.height<=second.y+1, 'dual lens frames overlap')
        }
        if (!ptz || !expected[0] && !expected[1]) assert.ok(await page.isHidden('#tplink-ptz'))
        if (!kudouding || !kudoudingPtz || !expected[2]) assert.ok(await page.isHidden('#kudouding-ptz'))
        const overflow = await page.evaluate(() => {
            const boxes = document.querySelectorAll('#devices,#camera-tabs,#camera-tabs button,.home-camera,.dual-lenses,.camera-ptz')
            return Math.max(document.documentElement.scrollWidth-innerWidth,...[...boxes].map(el=>el.scrollWidth-el.clientWidth))
        })
        assert.ok(overflow<=2, 'camera overflow '+overflow+'px at '+width+'px, '+tab)
    }
    const dual = ['tplink-1','tplink-2']
    const all = [...dual,'home-camera']
    const point = async (name, action) => {
        const button = page.locator('#'+name+'-ptz [data-ptz="'+action+'"]:enabled')
        await button.click()
        await button.waitFor()
    }
    const dualRequests = () => sources.slice(0,2).map(([,url])=>sim.calls[url] || 0)
    const setHidden = hidden => page.evaluate(hidden=>{
        if (hidden) Object.defineProperty(document,'hidden',{value:true,configurable:true})
        else delete document.hidden
        document.dispatchEvent(new Event('visibilitychange'))
    },hidden)
    try {
        await page.goto(origin+'/')
        await check('tplink',dual)
        assert.deepEqual(dualRequests(),[1,1])
        assert.ok(await page.isHidden('#tab-haimababi'))
        assert.ok(await page.isHidden('#home-camera-view'))
        // Do not reopen either stream until the returning session is verified.
        await setHidden(true)
        await check('tplink',[])
        sim.badSession=true
        await setHidden(false)
        await page.locator('#resume-retry').waitFor()
        assert.deepEqual(dualRequests(),[1,1])
        sim.badSession=false
        await page.click('#resume-retry')
        await check('tplink',dual)
        assert.deepEqual(dualRequests(),[2,2])
        // A deliberate stop survives inventory refreshes and backgrounding.
        await page.click('#tplink-camera-toggle')
        await check('tplink',[])
        await page.click('#refresh')
        await page.locator('#refresh:enabled').waitFor()
        await setHidden(true)
        await setHidden(false)
        await page.locator('#resume-check').waitFor({state:'hidden'})
        await page.locator('#refresh:enabled').waitFor()
        await check('tplink',[])
        assert.deepEqual(dualRequests(),[2,2])
        await page.click('#tplink-camera-toggle')
        await check('tplink',dual)
        await point('tplink','left')
        await point('tplink','stop')
        assert.ok(probes>0)
        assert.deepEqual(moves,['left','stop'])
        // Disconnect just one lens. Retrying it must leave the other stream open.
        const [one,two] = [...feeds.values()].map(feed=>[...feed.clients][0])
        two.end()
        await page.locator('#tplink-2-toggle').waitFor()
        await check('tplink',['tplink-1'])
        await page.click('#tplink-2-toggle')
        await check('tplink',dual)
        assert.ok(feeds.get(sources[0][1]).clients.has(one))
        await page.click('#tab-home')
        await check('home',['home-camera'])
        const quality = page.locator('#home-camera-profiles')
        assert.deepEqual(await quality.locator('option').allTextContents(),['流畅','原画'])
        assert.equal(await quality.inputValue(),'mjpeg:camera.mock')
        await quality.selectOption({label:'原画'})
        await page.locator('#home-camera-status').filter({hasText:'Home Assistant 未能提供视频'}).waitFor()
        await check('home',[])
        await quality.selectOption({label:'流畅'})
        await check('home',['home-camera'])
        assert.ok(await page.isHidden('#tplink-camera-view'))
        await page.click('#tab-tplink')
        await check('tplink',dual)
        await page.click('#tab-all')
        await check('all',all)
        if (process.env.CAMERA_SHOTS === '1') {
            await page.locator('#camera-tabs').evaluate(el=>{
                const board = document.querySelector('#devices')
                if (board.scrollHeight > board.clientHeight) {
                    window.scrollTo(0,0)
                    board.scrollTop += el.getBoundingClientRect().top - board.getBoundingClientRect().top
                } else {
                    window.scrollBy(0,el.getBoundingClientRect().top - document.querySelector('.masthead').offsetHeight - 8)
                }
            })
            await page.screenshot({path:screenshotPath('camera', 'cam-'+width+'.png')})
        }
        await page.click('#tplink-camera-toggle')
        await check('all',['home-camera'])
        await page.click('#home-camera-toggle')
        await check('all',[])
        // A new page starts both the HA camera and the pair in the all-camera layout.
        const previousProbes = probes
        layout='all'
        tplinkAutoplay=true
        ptz=false
        await page.reload()
        await check('all',all)
        await page.click('#home-camera-toggle')
        await check('all',dual)
        await page.click('#tplink-camera-toggle')
        await check('all',[])
        assert.equal(probes,previousProbes)
        assert.deepEqual(moves,['left','stop'])
        // A named HA camera and the direct pair each prepare an editable
        // question. Neither shortcut nor the comparison suggestion submits it.
        for (const [button,name] of [['#home-camera-ask','酷豆丁'],['#tplink-camera-ask','TP-LINK 双摄']]) {
            await page.click(button)
            await page.locator('.workspace[data-page="agent"]').waitFor()
            assert.ok((await page.inputValue('#message')).includes(name))
            await page.fill('#message','')
            await page.click('.nav-link[href="#devices"]')
        }
        await page.click('.nav-link[href="#agent"]')
        await page.click('#camera-prompt')
        assert.match(await page.inputValue('#message'),/酷豆丁.*TP-LINK/)
        assert.ok(!sim.calls['/api/chat'] && !sim.calls['/api/vision'])
        await page.click('#chat-settings-open')
        await page.locator('#vision-once-info').waitFor()
        assert.ok(await page.isVisible('#vision-basic-info'))
        assert.ok(await page.isHidden('#vision-ptz-info'))
        assert.ok(await page.isHidden('#vision-followup-info'))
        haimababi=true
        layout='tabs'
        tplinkAutoplay=false
        await page.goto(origin+'/#devices')
        await page.reload()
        await page.locator('#tab-home').waitFor()
        await check('tplink',[])
        await page.click('#tplink-camera-toggle')
        await check('tplink',dual)
        await page.click('#tab-haimababi')
        const haima = ['haimababi-camera']
        await check('haimababi',haima)
        assert.match(await page.innerText('#haimababi-camera-note'),/无声.*时间/)
        await page.click('#tab-all')
        await check('all',[...all,...haima])
        const haimaClients = feeds.get(sources[3][1]).clients
        const activeDual = [...feeds.get(sources[0][1]).clients][0]
        for (const client of haimaClients) client.end()
        await page.locator('#haimababi-camera-toggle').filter({hasText:'重试'}).waitFor()
        await check('all',all)
        await page.click('#haimababi-camera-toggle')
        await check('all',[...all,...haima])
        assert.ok(feeds.get(sources[0][1]).clients.has(activeDual))
        // A label refresh must neither switch the home feed nor restart a running direct stream.
        renamed=true
        await page.click('#refresh')
        await page.locator('#tab-haimababi').filter({hasText:'摇篮'}).waitFor()
        await page.locator('#tab-home').filter({hasText:'游戏区'}).waitFor()
        await check('all',[...all,...haima])
        assert.ok(feeds.get(sources[0][1]).clients.has(activeDual))
        assert.equal(await page.textContent('#tplink-camera-title'),'沙发边 · 直连')
        assert.equal(await page.textContent('#haimababi-camera-title'),'摇篮')
        assert.match(await page.textContent('#camera-prompt'), /游戏区.*沙发边.*摇篮/)
        await page.fill('#device-search','夜灯')
        assert.equal(await page.locator('.device-card').count(),1)
        assert.equal(await page.locator('#card-name-lamp em').count(),0)
        await page.fill('#device-search',sim.name)
        await page.click('#card-name-lamp')
        assert.equal(await page.textContent('#detail-title'),'夜灯<em>北</em>')
        await page.click('[aria-label="关闭设备详情"]')
        await page.fill('#device-search','')
        await page.click('#card-name-other')
        assert.deepEqual(await page.locator('#camera-profiles option').allTextContents(),['流畅','原画'])
        assert.equal(await page.inputValue('#camera-profiles'),'mjpeg:camera.other')
        await page.click('[aria-label="关闭设备详情"]')
        await page.click('#tplink-camera-ask')
        await page.locator('.workspace[data-page="agent"]').waitFor()
        assert.equal(await page.inputValue('#message'),'请看看"沙发边"现在的画面。')
        assert.ok(!sim.calls['/api/chat'])
        await page.fill('#message','')
        await page.click('.nav-link[href="#devices"]')
        renamed=false
        await page.click('#refresh')
        await page.locator('#tab-haimababi').filter({hasText:'海马爸比'}).waitFor()
        await page.locator('#tab-home').filter({hasText:'酷豆丁'}).waitFor()
        assert.doesNotMatch(await page.textContent('#camera-prompt'), /游戏区|沙发边|摇篮/)
        await page.click('#tab-home')
        await check('home',['home-camera'])
        dualEnabled=false
        await page.reload()
        await check('home',['home-camera'])
        assert.ok(await page.isHidden('#tab-tplink'))
        await page.click('#tab-haimababi')
        await check('haimababi',haima)
        await page.click('#haimababi-camera-ask')
        await page.locator('.workspace[data-page="agent"]').waitFor()
        assert.match(await page.inputValue('#message'),/海马爸比智慧 SC-AI28/)
        assert.ok(!sim.calls['/api/chat'] && !sim.calls['/api/vision'])
        if (width<900) assert.equal(await page.locator('#haimababi-camera-frame canvas').count(),0)
        homeEnabled=false
        await page.goto(origin+'/#devices')
        await page.reload()
        await page.locator('#haimababi-camera-toggle').waitFor()
        await check(null,[])
        await page.click('#haimababi-camera-toggle')
        await check(null,haima)
        haimababi=false
        await page.click('#refresh')
        await page.locator('#haimababi-camera-view').waitFor({state:'hidden'})
        await check(null,[])
        haimababi=true
        await page.click('#refresh')
        await page.locator('#haimababi-camera-view').waitFor()
        await check(null,[])
        // A lone TP-LINK device has no tab bar. Losing access while away
        // must prevent even a transient request with the old permission.
        haimababi=false
        dualEnabled=true
        tplinkAutoplay=true
        await page.reload()
        await check(null,dual)
        if (width<900) {
            await page.click('.nav-link[href="#agent"]')
            await check(null,[])
            await page.click('.nav-link[href="#devices"]')
            await check(null,dual)
        }
        const beforeRevoke = dualRequests()
        await setHidden(true)
        await check(null,[])
        dualEnabled=false
        await setHidden(false)
        await page.locator('#resume-check').waitFor({state:'hidden'})
        await page.locator('#tplink-camera-view').waitFor({state:'hidden'})
        assert.deepEqual(dualRequests(),beforeRevoke)

        // The direct preview has its own permission and stays playable during an HA outage.
        const haPath = sources[2][1]
        const haCalls = sim.calls[haPath]
        sources[2][1] = '/api/direct/kudouding/live.mjpeg'
        const directFeed = { frame:feeds.get(haPath).frame, clients:new Set(), direct:true }
        feeds.set(sources[2][1],directFeed)
        assert.equal(nurseryProbes,0)
        sim.haDown = kudouding = kudoudingPtz = true
        sim.originalRequests = []
        await page.reload()
        await check(null,['home-camera'])
        assert.equal(await page.textContent('#home-camera-title'),'酷豆丁摄像头')
        assert.deepEqual(await quality.locator('option').allTextContents(),['流畅','原画'])
        assert.equal(await quality.inputValue(),'smooth')
        await page.locator('#kudouding-ptz [data-ptz="up"]:enabled').waitFor()
        assert.equal(nurseryProbes,1)
        assert.deepEqual(nurseryMoves,[])
        assert.match(await page.textContent('#vision-ptz-info'),/酷豆丁云台/)
        assert.doesNotMatch(await page.textContent('#vision-ptz-info'),/TP-LINK/)
        for (const action of ['left','up','right','down','stop']) await point('kudouding',action)
        assert.deepEqual(nurseryMoves,['left','up','right','down','stop'])
        const [firstViewer] = directFeed.clients
        renamed = dualEnabled = ptz = true
        await page.click('#refresh')
        await page.locator('#tab-home').filter({hasText:'游戏区'}).waitFor()
        await page.click('#tab-all')
        await check('all',all)
        assert.ok(directFeed.clients.has(firstViewer))
        await point('tplink','up')
        await point('kudouding','down')
        assert.deepEqual(moves,['left','stop','up'])
        assert.deepEqual(nurseryMoves,['left','up','right','down','stop','down'])
        assert.match(await page.textContent('#vision-ptz-info'),/TP-LINK 云台.*酷豆丁云台/)
        kudoudingPtz=false
        await page.click('#refresh')
        await page.locator('#kudouding-ptz').waitFor({state:'hidden'})
        assert.ok(await page.isVisible('#tplink-ptz'))
        assert.ok(directFeed.clients.has(firstViewer))
        kudoudingPtz=true
        await page.click('#refresh')
        await page.locator('#kudouding-ptz [data-ptz="up"]:enabled').waitFor()
        await page.click('#tab-home')
        await quality.selectOption({label:'原画'})
        await page.locator('#home-camera-status').filter({hasText:/原画播放失败|连接已中断/}).waitFor()
        assert.deepEqual(sim.originalRequests[0],{site:'same-origin',destination:'video',query:''})
        await check('home',[])
        await quality.selectOption({label:'流畅'})
        await check('home',['home-camera'])
        // CAMERA_PYTHON can point to the camera venv to exercise the real fMP4 remux with synthetic frames.
        if (process.env.CAMERA_PYTHON) {
            sim.original = require('node:child_process').execFileSync(process.env.CAMERA_PYTHON, [
                '-I','-B','-X','utf8',path.join(__dirname,'..','adapters','test_kudouding.py'),'--sample-mp4',
            ], { windowsHide:true, timeout:10000 })
            await quality.selectOption({label:'原画'})
            await page.locator('#home-camera-view[data-state="playing"] video').waitFor()
            assert.equal(await page.locator('#home-camera-frame video').evaluate(v=>v.videoWidth),160)
            await point('kudouding','left')
            assert.equal(nurseryMoves.at(-1),'left')
            await quality.selectOption({label:'流畅'})
            await check('home',['home-camera'])
        }
        await page.click('#home-camera-ask')
        await page.locator('.workspace[data-page="agent"]').waitFor()
        assert.equal(await page.inputValue('#message'),'请看看"游戏区"现在的画面。')
        assert.ok(!sim.calls['/api/chat'] && !sim.calls['/api/vision'])
        await page.click('.nav-link[href="#devices"]')
        await check('home',['home-camera'])
        const directCalls = sim.calls[sources[2][1]]
        await setHidden(true)
        await check('home',[])
        sim.badSession = true
        await setHidden(false)
        await page.locator('#resume-retry').waitFor()
        assert.equal(sim.calls[sources[2][1]],directCalls)
        sim.badSession = false
        await page.click('#resume-retry')
        await check('home',['home-camera'])
        kudouding=false
        await page.click('#refresh')
        await page.locator('#home-camera-view').waitFor({state:'hidden'})
        await check(null,[])
        assert.equal(sim.calls[haPath],haCalls)

        // A remote account can be granted just the single feed, both devices
        // or neither. Render actual MJPEG canvas frames, including on WebView.
        remote = kudouding = true
        sim.haDown = ptz = kudoudingPtz = dualEnabled = renamed = false
        const priorProbes = nurseryProbes, priorOriginals = sim.originalRequests.length
        await page.reload()
        await page.locator('#home-camera-toggle').waitFor()
        await check(null,[])
        assert.match(await page.textContent('#home-camera-title'),/酷豆丁.*远程预览/)
        assert.deepEqual(await quality.locator('option').allTextContents(),['流畅'])
        await page.click('#home-camera-toggle')
        await check(null,['home-camera'])
        assert.ok(await page.isHidden('#home-camera-ask'))
        await setHidden(true)
        await check(null,[])
        await setHidden(false)
        await check(null,['home-camera'])
        dualEnabled = true
        await page.click('#refresh')
        await page.click('#tab-all')
        await check('all',all)
        assert.ok(await page.isHidden('#tplink-camera-ask'))
        await page.click('#tab-home')
        await check('home',['home-camera'])
        await setHidden(true)
        await check('home',[])
        const lastRequest = sim.calls[sources[2][1]]
        kudouding = false
        await setHidden(false)
        await page.locator('#home-camera-view').waitFor({state:'hidden'})
        await check(null,dual)
        assert.equal(sim.calls[sources[2][1]],lastRequest)
        assert.equal(nurseryProbes,priorProbes)
        assert.equal(sim.originalRequests.length,priorOriginals)
        console.log('OK mock camera deck',width,android ? 'Android shell' : 'web')
    } finally {
        await context.close()
        for (const feed of feeds.values()) for (const res of feed.clients) res.end()
        for (const client of clients) client.end()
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
    const access = {agentCamera:'ptz',visionConfigured:true,visionMinutes:3,tplinkCamera:true,tplinkPtz:true,tplinkAutoplay:false}
    const exchanges = [
        ['请看看 TP-LINK 双摄，小朋友在做什么？','小朋友在搭积木。','TP-LINK 双摄',['inspect_camera'],'查看摄像头'],
        ['两个地方都看看','两个视角都看到红色积木。','酷豆丁 · TP-LINK 双摄',['list_cameras','inspect_cameras'],'列出摄像头、对照多个摄像头'],
        ['刚才是哪种颜色？','刚才看到的是红色。','近期观察',['recall_observation'],'回顾近期画面'],
        ['往左转一下','已向左点动一次。','TP-LINK 云台',['control_ptz'],'控制云台'],
        ['另一台呢？','酷豆丁拍到了书架。','酷豆丁',[],null],
    ]
    const messages = []
    await context.route('**/*', async route => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.origin !== origin) return route.abort()
        if (url.pathname === '/api/session') {
            const base = await (await route.fetch()).json()
            return route.fulfill({json:{...base,...access,childActivity:status}})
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
            const input = req.postDataJSON()
            assert.equal(input.sessionStamp,sim.stamp)
            const [question,answer,cameraLabel,tools] = exchanges[messages.length]
            assert.equal(input.message,question)
            messages.push(input.message)
            return route.fulfill({json:{answer,tools,cameraLabel}})
        }
        return route.continue()
    })
    try {
        await page.goto(origin+'/#devices')
        await page.locator('#tplink-camera-toggle:enabled').waitFor()
        assert.equal(await page.locator('#tplink-camera-view input').count(),0)
        await page.locator('#child-privacy').filter({hasText:/千问.*观察文字.*对话模型.*3 分钟/}).waitFor()
        await page.click('#child-toggle')
        await page.locator('#child-consent-copy').filter({hasText:'千问'}).waitFor()
        assert.equal(status.enabled, false)
        await page.click('#child-confirm')
        await page.locator('#child-toggle').filter({hasText:'停止'}).waitFor()
        const overflow = () => page.evaluate(()=>document.documentElement.scrollWidth - innerWidth)
        assert.ok(await overflow() <= 2, 'device overflow at '+width)
        await page.click('#child-ask')
        await page.locator('.camera-answer').filter({hasText:'小朋友在搭积木'}).waitFor()
        assert.deepEqual(messages,[exchanges[0][0]])
        assert.match(await page.innerText('.camera-answer .chat-tools'),/查看摄像头/)
        assert.ok(clients.size)
        status.last = {at:ts(),text:'小朋友在翻书。',error:false}
        emit('child_activity', status)
        await page.locator('#child-chat-text').filter({hasText:status.last.text}).waitFor()
        assert.ok(await overflow() <= 2, 'chat overflow at '+width)
        await page.click('#child-stop')
        await page.locator('#child-stop').waitFor({state:'hidden'})
        assert.equal(status.enabled,false)
        assert.doesNotMatch(await page.innerText('#child-chat-text'),/翻书/)
        await page.locator('#child-chat-text').filter({hasText:'对照摄像头'}).waitFor()
        for (const [question, answer, label, , skill] of exchanges.slice(1)) {
            await page.fill('#message',question)
            await page.click('#send-message')
            const bubble = page.locator('.camera-answer').filter({hasText:answer})
            await bubble.waitFor()
            assert.equal((await bubble.locator('.chat-role').innerText()).trim(),label)
            if (skill) assert.equal(await bubble.locator('.chat-tools').innerText(),'技能调用 · '+skill)
        }
        assert.deepEqual(messages,exchanges.map(row=>row[0]))
        assert.ok(!sim.calls['/api/vision'] && !sim.calls['/api/direct/tplink/ptz'])
        assert.equal(status.enabled,false)
        assert.ok(await overflow() <= 2, 'camera chat overflow at '+width)
        await page.click('#chat-settings-open')
        await page.locator('#vision-basic-info').filter({hasText:/千问.*观察文字.*对话模型.*计费/}).waitFor()
        await page.locator('#vision-followup-info').filter({hasText:/3 分钟.*追问/}).waitFor()
        await page.locator('#vision-ptz-info').filter({hasText:/TP-LINK 云台.*不会自动巡航/}).waitFor()
        assert.ok(await page.isHidden('#vision-once-info'))
        for (const [agentCamera,agentConfigured] of [['off',true],['read',false]]) {
            Object.assign(access,{agentCamera,agentConfigured,visionConfigured:agentCamera!=='off'})
            await page.goto(origin+'/#devices')
            await page.reload()
            await page.locator('#child-toggle:enabled').waitFor()
            assert.ok(await page.isDisabled('#child-ask'))
            assert.ok(await page.isHidden('#tplink-camera-ask'))
            await page.click('.nav-link[href="#agent"]')
            assert.equal(await page.isEnabled('#message'),agentConfigured)
            assert.ok(await page.isHidden('#camera-prompt'))
            await page.click('#chat-settings-open')
            assert.ok(await page.isHidden('#vision-notice'))
        }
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
            await page.screenshot({path:screenshotPath('v3.5-catalog', name+'-'+width+'.png'), animations:'disabled'})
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
    let cameraReply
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
                if (cameraReply) {
                    const json = cameraReply
                    cameraReply = null
                    return route.fulfill({json})
                }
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
        cameraReply = {answer:'临时看图结果',tools:['inspect_camera'],cameraLabel:'酷豆丁'}
        await page.fill('#message', '看看模拟画面')
        await page.click('#send-message')
        await page.getByText('临时看图结果',{exact:true}).waitFor()
        assert.equal((await page.innerText('.camera-answer .chat-role')).trim(),'酷豆丁')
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
const androidVoiceAgent = 'Mozilla/5.0 (Linux; Android 15; wv) Mobile HouseholdAndroid/1'
async function runVoice(browser, origin, width, android = false) {
    reset(true, false)
    const mobile = width < 900
    const context = await browser.newContext({
        locale:'zh-CN', isMobile:mobile, hasTouch:mobile, serviceWorkers:'block',
        ...(android && {userAgent:androidVoiceAgent}),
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
        await page.locator('#call-open').waitFor()
        assert.ok(await page.locator('#omni-bar').isHidden())
        if (!android && process.env.CHAT_VOICE_SCREENSHOTS === '1') {
            await page.locator('#chat-dock').screenshot({path:screenshotPath('voice', 'voice-composer-'+width+'.png')})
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
        if (!android && process.env.CHAT_VOICE_SCREENSHOTS === '1') {
            await page.locator('#agent').screenshot({path:screenshotPath('voice', 'voice-chat-'+width+'.png')})
        }
        console.log('OK chat voice',width,android ? 'Android shell' : 'web','hold, cancel, shared chat, draft, voice selection, optional TTS')
    } finally {
        await context.close()
        for (const client of clients) client.end()
        clients.clear()
    }
}
// CHAT_CALL=1 uses Chromium's synthetic microphone and intercepts all voice
// grants and WebSockets before any request can reach a provider.
async function runCall(browser, origin, width, android = false) {
    reset(true,false)
    const context = await browser.newContext({locale:'zh-CN',isMobile:width < 900,hasTouch:width < 900,
        ...(android && {userAgent:androidVoiceAgent}),
        serviceWorkers:'block',viewport:{width,height:width === 320 ? 568 : 840}})
    let voiceMemory = false
    const turns = []
    const requests = []
    const sockets = []
    const add = (role, content) => turns.push({role,content,id:turns.length+1,source:'voice'})
    try {
        await context.route('**/*', async route => {
            const req = route.request()
            const url = new URL(req.url())
            if (url.origin !== origin) return route.abort()
            if (url.pathname === '/api/chat/history') {
                return route.fulfill({json:{sessionStamp:sim.stamp,memberAvailable:true,voiceMemory,turns,revision:'0.0'}})
            }
            if (!['/api/memories','/api/voice/memory-access','/api/voice/access'].includes(url.pathname)) return route.continue()
            assert.equal(req.method(),'POST')
            assert.equal(req.headers()['x-dashboard-session'],sim.stamp)
            const body = req.postDataJSON()
            assert.equal(body.sessionStamp,sim.stamp)
            requests.push(url.pathname)
            if (url.pathname === '/api/memories') {
                assert.deepEqual(body,{action:'settings',voiceMemory:true,sessionStamp:sim.stamp})
                voiceMemory = true
                return route.fulfill({json:{ok:true}})
            }
            const protocol = url.pathname.endsWith('memory-access') ? 'household-memory.' : 'household-voice.'
            return route.fulfill({json:{ok:true,protocol:protocol+'a'.repeat(43)}})
        })
        await context.routeWebSocket('**/*', ws => {
            const url = new URL(ws.url())
            assert.equal(url.host,new URL(origin).host)
            assert.equal(url.pathname,'/api/voice/realtime')
            sockets.push(ws)
            if (sockets.length === 1) {
                // Only acknowledge speech after an audible 80 ms frame of 16 kHz PCM16 arrives.
                let heard = false
                ws.onMessage(frame => {
                    if (heard || !Buffer.isBuffer(frame) || !frame.some(byte => byte !== 0)) return
                    assert.equal(frame.length, 2560)
                    heard = true
                    ws.send(JSON.stringify({type:'transcript',id:'user',role:'user',text:'纸',final:false}))
                })
            }
            ws.send(JSON.stringify({type:'ready'}))
        })
        const page = await context.newPage()
        page.setDefaultTimeout(6000)
        page.on('pageerror', e=>errors.push(e.stack))
        const dialog = page.locator('#call-dialog')
        const labels = page.locator('#thread .voice-turn .chat-role')
        const answers = page.locator('#thread .chat-answer')
        const status = page.locator('#omni-status')
        const caption = (role,text,final=true) => sockets.at(-1).send(JSON.stringify({type:'transcript',id:role,role,text,final}))
        const layout = async () => assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth+1 &&
            el.getBoundingClientRect().bottom <= innerHeight+1 && el.getBoundingClientRect().left >= 0 &&
            [...el.querySelectorAll('.call-actions button')].every(button => !button.clientWidth ||
                (button.clientWidth >= 80 && button.scrollHeight <= button.clientHeight+1))))
        await page.goto(origin+'/#agent')
        await page.fill('#message','保留模拟草稿')
        await page.click('#call-open')
        await page.getByText('开启并拨打个人通话',{exact:true}).waitFor()
        assert.deepEqual(requests,[])
        await layout()
        if (!android && process.env.CHAT_CALL_SCREENSHOTS === '1') {
            await page.screenshot({path:screenshotPath('call', 'call-open-'+width+'.png')})
        }
        if (android) {
            await page.evaluate(() => {
                const media = navigator.mediaDevices
                const original = media.getUserMedia
                media.getUserMedia = async () => {
                    media.getUserMedia = original
                    throw new DOMException('mock denial', 'NotAllowedError')
                }
            })
            await page.click('#omni-personal')
            await status.filter({hasText:'家庭管家'}).filter({hasText:'麦克风权限被拒绝'}).waitFor()
            assert.doesNotMatch(await status.innerText(),/mock denial/)
            assert.deepEqual(requests,[])
            assert.equal(sockets.length,0)
            assert.equal(voiceMemory,false)
        }
        await page.click('#omni-personal')
        await status.filter({hasText:'已接通'}).waitFor()
        assert.equal(new URL(sockets[0].url()).searchParams.get('personal'),'1')
        assert.deepEqual(requests,['/api/memories','/api/voice/memory-access'])
        await page.locator('#call-captions').getByText('纸',{exact:true}).waitFor()
        caption('user','纸船')
        caption('assistant','先折两次')
        await page.locator('#call-captions').getByText('先折两次').waitFor()
        assert.equal(await page.locator('#call-captions p').count(),2)
        assert.equal(await answers.count(),0)
        add('user','纸船')
        add('assistant','先折两次')
        emit('chat-history',{sessionStamp:'another-login'})
        await page.click('#omni-mute')
        await status.filter({hasText:'已静音'}).waitFor()
        assert.equal(await answers.count(),0)
        emit('chat-history',{sessionStamp:sim.stamp})
        await page.locator('#thread').getByText('先折两次').waitFor()
        await layout()
        if (!android && process.env.CHAT_CALL_SCREENSHOTS === '1') {
            await page.screenshot({path:screenshotPath('call', 'call-active-'+width+'.png')})
        }
        await page.click('#omni-toggle')
        await dialog.waitFor({state:'hidden'})
        assert.equal(await page.inputValue('#message'),'保留模拟草稿')
        assert.equal(await page.locator('#call-captions p').count(),0)
        assert.deepEqual(await labels.allTextContents(),['你 · 实时通话','模拟管家 · 实时通话'])
        assert.ok(await labels.first().isVisible())
        await page.click('#call-open')
        await layout()
        await page.click('#omni-personal')
        await status.filter({hasText:'已接通'}).waitFor()
        add('user','纸船')
        add('assistant','再展开')
        // A lost server event must be reconciled by the hangup refresh.
        await page.click('#call-close')
        await page.locator('#thread').getByText('再展开').waitFor()
        assert.deepEqual(await answers.allTextContents(),turns.map(t=>t.content))
        await page.click('#call-open')
        await page.click('#omni-toggle')
        await status.filter({hasText:'已接通'}).waitFor()
        assert.equal(new URL(sockets.at(-1).url()).searchParams.has('personal'),false)
        caption('user','临时字幕')
        await page.getByText('临时字幕').waitFor()
        await page.keyboard.press('Escape')
        await dialog.waitFor({state:'hidden'})
        assert.doesNotMatch(await page.locator('body').textContent(), /临时字幕/)
        assert.deepEqual(requests,['/api/memories','/api/voice/memory-access','/api/voice/memory-access','/api/voice/access'])
        await page.reload()
        await page.getByText('再展开').waitFor()
        assert.deepEqual(await answers.allTextContents(),turns.map(t=>t.content))
        console.log('OK chat calls',width,android ? 'Android shell, deny then retry' : 'web','audio frames, personal, shared, live captions, SSE, hangup, reload')
    } finally {
        await context.close()
        for (const client of clients) client.end()
        clients.clear()
    }
}
async function runAccounts(browser, origin, width) {
    reset(true,true)
    const android = width === 390
    const context = await browser.newContext({locale:'zh-CN',isMobile:width < 900,hasTouch:width < 900,
        ...(android && {userAgent:'Mozilla/5.0 (Linux; Android 13; Mobile) HouseholdAndroid/1'}),
        serviceWorkers:'block',viewport:{width,height:width === 320 ? 568 : 840}})
    const empty = () => ({thinking:false,autoSpeak:false,voice:''})
    const profiles = new Map()
    let current = {name:'',line:'原有的个人对话',preferences:empty()}
    let revision = 0
    let protectedReads = 0
    let profileOffline = true
    let available = false
    let staleExit
    let secure = true
    let remote = false
    let appLogin
    let appSession = false
    let directAttempts = 0
    const rotate = () => { sim.stamp = 'mock-account-' + ++revision }
    const profile = () => ({sessionStamp:sim.stamp,available,secure,protected:!current || profiles.size > 0,
        setupRequired:!current && !profiles.size,
        locked:!current,name:available && current?.name || '',preferences:available && current?.preferences || empty()})
    try {
        await context.addInitScript(() => {
            localStorage.setItem('household.omni.voice','Cherry')
            window.EventSource = class extends EventSource {
                constructor(...args) {
                    super(...args)
                    this.addEventListener('ready',event => { window.accountStream = JSON.parse(event.data).sessionStamp })
                }
            }
        })
        await context.route('**/*', async route => {
            const req = route.request()
            const url = new URL(req.url())
            if (url.origin !== origin) return route.abort()
            const path = url.pathname
            const json = (json,status=200) => route.fulfill({json,status})
            if (path === '/api/session' && sim.auth) return json({
                authenticated:true,accounts:true,dashboardVersion:3,sessionStamp:sim.stamp,remote,remoteSetup:!remote && !appSession,
                appSession,
                agentConfigured:true,agentModel:'模拟模型',persona:{name:'管家',greeting:'测试问候。'},
                ttsConfigured:true,omniDefaultVoice:'Sunny',trusted:{days:30,deviceAuth:'active',restored:true},
                omniVoices:[{id:'Sunny',name:'四川晴儿',style:'四川话',group:'方言'},
                    {id:'Cherry',name:'芊悦',style:'自然',group:'普通话'}],
            })
            if (appLogin && !sim.auth && path === '/api/session') return json({authenticated:false,appLogin})
            if (path === '/api/app/login') {
                directAttempts++
                assert.ok(android && !sim.auth && appLogin === 'ready')
                assert.equal(req.method(),'POST')
                assert.equal(req.headers()['x-dashboard-session'],undefined)
                const body = req.postDataJSON()
                assert.deepEqual(Object.keys(body).sort(),['name','password'])
                if (!profiles.has(body.name) || profiles.get(body.name).pass !== body.password) return json({error:'账号名或密码不正确。'},401)
                current = profiles.get(body.name)
                sim.auth = appSession = true
                rotate()
                return json({ok:true})
            }
            if (android && appLogin && !sim.auth && /^\/(api|auth)\//.test(path)) {
                errors.push('App requested protected path before login: '+path)
                return json({error:'未登录'},401)
            }
            if (!['/api/account','/api/chat/history','/api/memories','/api/proactive','/api/logout'].includes(path)) return route.continue()
            if (path === '/api/logout' && staleExit) {
                assert.equal(req.headers()['x-dashboard-session'],staleExit)
                assert.notEqual(staleExit,sim.stamp)
                staleExit = null
                return json({error:'过期标签页'},401)
            }
            if (req.headers()['x-dashboard-session'] !== sim.stamp) {
                errors.push('missing account stamp on ' + path)
                return json({error:'过期标签页'},401)
            }
            if (path === '/api/logout') {
                if (appSession) { current = null; appSession = false }
                return route.continue()
            }
            if (path !== '/api/account') {
                if (!current) {
                    errors.push('read private data while locked: ' + path)
                    return json({error:'未登录'},423)
                }
                protectedReads++
                if (path === '/api/chat/history') return json({
                    sessionStamp:sim.stamp,memberAvailable:true,revision:'1.0',hasMore:false,
                    turns:current.line ? [{id:1,role:'user',content:current.line,tools:[],createdAt:ts()}] : [],
                })
                return route.continue()
            }
            if (req.method() === 'GET') return profileOffline ? json({error:'连接失败'},503) : json(profile())
            const body = req.postDataJSON()
            assert.equal(body.sessionStamp,sim.stamp)
            if (body.action === 'preferences') {
                Object.assign(current.preferences,body.preferences)
                return json(profile())
            }
            if (body.action === 'lock') {
                current = null
                if (appSession) sim.auth = appSession = false
            }
            else if (body.action === 'login') {
                if (profiles.get(body.name)?.pass !== body.password) return json({error:'账号名或密码不正确。'},403)
                current = profiles.get(body.name)
            } else if (body.action === 'changePassword') {
                if (body.oldPassword !== current.pass) return json({error:'密码不正确。'},403)
                current.pass = body.password
            } else {
                errors.push('unexpected dashboard account action: ' + body.action)
                return json({error:'未知操作'},400)
            }
            rotate()
            return json(profile())
        })
        const page = await context.newPage()
        page.setDefaultTimeout(4500)
        page.on('pageerror',e => errors.push(e.stack))
        const click = id => page.click('#'+id)
        const visible = id => page.locator('#'+id).waitFor()
        const hidden = id => page.locator('#'+id).waitFor({state:'hidden'})
        const settings = async () => { await click('chat-settings-open'); await click('chat-account-open') }
        const name = '小青'
        const pass = 'offline-test-password'
        // SSE can become ready before the dynamically imported suggestions
        // module finishes its first protected request. Rotate the fixture's
        // account only after both have loaded. Keep all stamp checks strict.
        const dashboardReady = tab => tab.waitForFunction(stamp =>
            window.accountStream === stamp && document.querySelector('#proactive-preview')?.textContent, sim.stamp)
        const panelLock = async () => {
            await dashboardReady(page)
            current = null
            if (appSession) sim.auth = appSession = false
            rotate()
            emit('account-changed',{sessionStamp:sim.stamp})
        }
        const submit = async (user,password) => {
            if (user) await page.fill('#account-name',user)
            await page.fill('#account-password',password)
            if (!user) await page.fill('#account-confirm',password)
            await click('account-submit')
        }
        const layout = async () => {
            await visible('account-dialog')
            assert.equal(await page.locator('#account-create').count(),0)
            assert.equal(await page.locator('#account-actions a[href="household://connection"]').count(),android ? 1 : 0)
            if (process.env.ACCOUNT_SCREENSHOTS === '1') {
                const name = await page.textContent('#account-title')
                await page.screenshot({path:screenshotPath('assistant-account', 'assistant-account-'+width+'-'+name+'.png')})
            }
            assert.ok(await page.evaluate(() => {
                const dialog = document.querySelector('#account-dialog')
                return dialog.scrollWidth <= dialog.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1
            }))
        }
        await page.goto(origin+'/#account')
        await visible('account-retry')
        assert.equal(await page.locator('#dashboard').isVisible(),false)
        assert.equal(protectedReads,0)
        profileOffline = false
        await click('account-retry')
        await visible('account-close')
        await hidden('account-password')
        await page.locator('#omni-voice-name').filter({hasText:'四川晴儿'}).waitFor()
        available = true
        await click('account-retry')
        // Creation, resets and deletions run entirely in the Windows panel.
        const setupOnly = async () => {
            await page.locator('#account-hint').filter({hasText:'管家配置 → 账号中心'}).waitFor()
            await hidden('account-password')
            await hidden('account-submit')
            await visible('account-retry')
            await layout()
        }
        await setupOnly()
        for (const publicSite of [true,false]) {
            remote = publicSite
            await page.reload()
            await settings()
            await setupOnly()
        }
        profiles.set(name,{...current,name,pass})
        await panelLock()
        await visible('account-name')
        await layout()
        await submit(name,'🙂'.repeat(7))
        await page.locator('#account-error').filter({hasText:'密码长度'}).waitFor()
        await submit(name,pass)
        await hidden('account-dialog')
        await page.getByText('原有的个人对话').waitFor()
        await page.locator('#omni-voice-name').filter({hasText:'四川晴儿'}).waitFor()
        if (width <= 390) {
            await page.click('.nav-link[href="#devices"]')
            await visible('account-open')
            if (process.env.ACCOUNT_SCREENSHOTS === '1') await page.screenshot({path:screenshotPath('assistant-account', 'assistant-account-'+width+'-devices.png')})
            assert.ok(await page.locator('#account-open').evaluate(button =>
                button.getBoundingClientRect().left >= document.querySelector('a.brand').getBoundingClientRect().right))
            await click('account-open')
            await layout()
            await click('account-close')
            await page.click('.nav-link[href="#agent"]')
        }
        await click('chat-settings-open')
        await page.locator('#chat-settings .thinking-switch').click()
        await click('chat-settings-close')
        await page.check('#voice-auto')
        await click('omni-choose')
        await page.getByRole('button',{name:/使用芊悦/}).click()
        await page.fill('#message','原账号的未发草稿')
        await settings()
        await layout()
        await click('account-lock')
        await visible('account-name')
        await layout()
        assert.deepEqual(profiles.get(name).preferences,{thinking:true,autoSpeak:true,voice:'Cherry'})
        assert.equal(await page.locator('#dashboard').isVisible(),false)
        assert.doesNotMatch(await page.locator('body').textContent(),/原有的个人对话/)
        await page.keyboard.press('Escape')
        await visible('account-dialog')
        const reads = protectedReads
        await submit(name,'incorrect')
        await page.locator('#account-error').filter({hasText:'不正确'}).waitFor()
        assert.equal(await page.inputValue('#account-password'),'')
        assert.equal(protectedReads,reads)
        profiles.set('阿蓝',{name:'阿蓝',pass:pass+'2',preferences:empty()})
        await submit('阿蓝',pass+'2')
        await hidden('account-dialog')
        await visible('message')
        await page.locator('#omni-voice-name').filter({hasText:'四川晴儿'}).waitFor()
        assert.equal(await page.inputValue('#message'),'')
        assert.equal(await page.isChecked('#thinking-mode'),false)
        assert.equal(await page.isChecked('#voice-auto'),false)
        assert.doesNotMatch(await page.locator('body').textContent(),/原有的个人对话/)
        await settings()
        await click('account-lock')
        await visible('account-name')
        await submit(name,pass)
        await page.getByText('原有的个人对话').waitFor()
        await page.locator('#omni-voice-name').filter({hasText:'芊悦'}).waitFor()
        assert.equal(await page.isChecked('#thinking-mode'),true)
        assert.equal(await page.isChecked('#voice-auto'),true)
        await settings()
        await click('account-password-change')
        await page.fill('#account-old',pass)
        await submit('',pass+'3')
        await hidden('account-dialog')
        await page.getByText('原有的个人对话').waitFor()
        assert.equal(current.pass,pass+'3')
        const active = current
        active.pass = pass+'4'
        await panelLock()
        await visible('account-name')
        assert.doesNotMatch(await page.locator('body').textContent(),/原有的个人对话/)
        await submit(name,pass+'3')
        await page.locator('#account-error').filter({hasText:'不正确'}).waitFor()
        await submit(name,active.pass)
        await page.getByText('原有的个人对话').waitFor()
        // An account change in a different tab must cover this page too.
        const other = await context.newPage()
        other.setDefaultTimeout(4500)
        await other.goto(origin+'/#account')
        await dashboardReady(other)
        await other.click('#account-lock')
        await visible('account-name')
        assert.doesNotMatch(await page.locator('body').textContent(),/原有的个人对话/)
        await other.close()
        // A delayed logout from this page must not log out the next account.
        staleExit = sim.stamp
        current = active
        rotate()
        await click('account-exit')
        await page.getByText('原有的个人对话').waitFor()
        assert.equal(staleExit,null)
        assert.equal(sim.auth,true)
        available = false
        await page.reload()
        await settings()
        await hidden('account-current')
        await hidden('account-password-change')
        await visible('account-retry')
        await click('account-lock')
        await visible('account-exit')
        available = true
        for (const publicSite of [false,true]) {
            remote = publicSite
            await page.reload()
            await visible('account-name')
            await submit(name,active.pass)
            await page.getByText('原有的个人对话').waitFor()
            await settings()
            await visible('account-lock')
            if (publicSite) await hidden('account-password-change')
            else await visible('account-password-change')
            await click('account-lock')
            await visible('account-name')
        }
        remote = false
        await page.reload()
        await submit(name,active.pass)
        await page.getByText('原有的个人对话').waitFor()
        profiles.delete(name)
        await panelLock()
        await visible('account-name')
        assert.doesNotMatch(await page.locator('body').textContent(),/原有的个人对话/)
        await submit(name,active.pass)
        await page.locator('#account-error').filter({hasText:'不正确'}).waitFor()
        await submit('阿蓝',pass+'2')
        await visible('message')
        profiles.delete('阿蓝')
        await panelLock()
        await setupOnly()
        await hidden('account-close')
        assert.equal(await page.locator('#dashboard').isVisible(),false)
        profiles.set(name,{name,pass,preferences:empty()})
        rotate()
        await click('account-retry')
        await visible('account-name')
        secure = false
        await page.reload()
        await layout()
        await hidden('account-password')
        await click('account-exit')
        await hidden('account-dialog')
        assert.equal(sim.auth,false)
        await page.goto(origin+'/#account')
        await page.locator('#sign-in[href="/auth/login?view=account"]').waitFor({state:'attached'})
        // The new LAN endpoint drives the installed WebView. Regular browsers
        // and a shell connected to an old server retain their existing flow.
        secure = true
        appLogin = 'ready'
        await page.goto(origin+'/#agent')
        await page.reload()
        if (!android) {
            await visible('sign-in')
            await hidden('account-dialog')
            assert.equal(directAttempts,0)
        } else {
            const startReads = protectedReads
            const loginScreen = async () => {
                await visible('account-name')
                await hidden('dashboard')
                await hidden('sign-in')
                await hidden('account-close')
                await hidden('account-exit')
                await visible('account-brand')
                await layout()
            }
            await loginScreen()
            for (const [status,hint] of [['setup','授权默认连接'],['empty','创建账号'],['https','HTTPS']]) {
                appLogin = status
                await page.reload()
                await visible('account-retry')
                await page.locator('#account-hint').filter({hasText:hint}).waitFor()
                await hidden('account-password')
                await hidden('account-exit')
                await hidden('dashboard')
                await layout()
            }
            appLogin = 'ready'
            await click('account-retry')
            await loginScreen()
            await submit(name,'incorrect')
            await page.locator('#account-error').filter({hasText:'不正确'}).waitFor()
            assert.equal(await page.inputValue('#account-password'),'')
            assert.equal(protectedReads,startReads)
            profiles.get(name).line = '仅限直登成员的对话'
            await submit(name,pass)
            await page.getByText('仅限直登成员的对话').waitFor()
            await settings()
            await click('account-lock')
            await loginScreen()
            assert.doesNotMatch(await page.locator('body').textContent(),/仅限直登成员的对话/)
            await submit(name,pass)
            await page.getByText('仅限直登成员的对话').waitFor()
            await click('chat-settings-open')
            await click('chat-sign-out')
            await loginScreen()
            await submit(name,pass)
            await page.getByText('仅限直登成员的对话').waitFor()
            await panelLock()
            await loginScreen()
            assert.equal(directAttempts,4)
            assert.equal(sim.auth,false)
            assert.doesNotMatch(await page.locator('body').textContent(),/仅限直登成员的对话/)
            // The phone can miss the change event while asleep. A resumed
            // session must show the revoked connection before any private read.
            await submit(name,pass)
            await page.getByText('仅限直登成员的对话').waitFor()
            await dashboardReady(page)
            current = null
            sim.auth = appSession = false
            appLogin = 'setup'
            rotate()
            await page.evaluate(() => window.dispatchEvent(new Event('online')))
            await page.locator('#account-hint').filter({hasText:'授权默认连接'}).waitFor()
            await hidden('dashboard')
            await hidden('account-password')
            assert.doesNotMatch(await page.locator('body').textContent(),/仅限直登成员的对话/)
        }
        console.log('OK assistant accounts',width,android ? 'Android shell' : 'web','login, switch, preferences, lock, panel account creation, reset and removal')
    } finally { await context.close() }
}

async function main(){
    app.listen(0,'127.0.0.1')
    await once(app,'listening')
    const origin='http://127.0.0.1:'+app.address().port
    let browser
    try {
        browser=await chromium.launch({channel:'chrome',headless:true,args:[...(testVoice || testCall ? ['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']:[]),'--disable-background-networking','--disable-sync','--disable-component-update','--disable-default-apps','--disable-domain-reliability','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
        if (process.env.DASHBOARD_ACCOUNTS === '1') {
            for (const width of [1440,390,320]) await runAccounts(browser,origin,width)
            assert.deepEqual(errors,[])
            return
        }
        if (testCall) {
            for (const width of [1440,390,320]) await runCall(browser,origin,width)
            await runCall(browser,origin,390,true)
            assert.deepEqual(errors,[])
            return
        }
        if (process.env.CAMERA_DECK === '1') {
            for (const width of [1440,390,320]) await runCameraDeck(browser,origin,width)
            await runCameraDeck(browser,origin,390,true)
            assert.deepEqual(errors,[])
            return
        }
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
            await runVoice(browser,origin,390,true)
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
