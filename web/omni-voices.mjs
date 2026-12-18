// qwen3-tts-flash-realtime voices and WAV samples from the realtime table only.
// https://help.aliyun.com/zh/model-studio/qwen-tts-voice-list
const catalog = [
    ['Cherry', '芊悦', '阳光亲切', '日常', '20250211/tixcef/cherry.wav'],
    ['Serena', '苏瑶', '温柔女声', '日常', '20250211/bxokea/serena.wav'],
    ['Ethan', '晨煦', '温暖男声 · 北方口音', '日常', '20250211/emaqdp/ethan.wav'],
    ['Chelsie', '千雪', '动漫风格', '日常', '20250211/vnpxgw/chelsie.wav'],
    ['Momo', '茉兔', '活泼逗趣', '日常', '20251120/rvzrcx/Momo.wav'],
    ['Vivian', '十三', '俏皮直爽', '日常', '20251120/eetwkj/Vivian.wav'],
    ['Moon', '月白', '爽朗男声', '日常', '20251120/bcaqju/Moon.wav'],
    ['Maia', '四月', '知性自然', '日常', '20251120/fewawx/Maia.wav'],
    ['Kai', '凯', '舒缓男声', '日常', '20251120/maiqbf/Kai.wav'],
    ['Nofish', '不吃鱼', '平舌音 · 随性', '日常', '20251120/xurcmx/Nofish.wav'],
    ['Bella', '萌宝', '可爱童声', '日常', '20251120/optibu/Bella.wav'],
    ['Jennifer', '詹妮弗', '美式女声', '日常', '20251120/fejjiv/Jennifer.wav'],
    ['Ryan', '甜茶', '节奏鲜明', '日常', '20251120/wsytum/Ryan.wav'],
    ['Katerina', '卡捷琳娜', '成熟御姐', '日常', '20251120/fschpb/Katerina.wav'],
    ['Aiden', '艾登', '美式男声', '日常', '20251120/hgxtqi/Aiden.wav'],
    ['Jada', '上海阿珍', '上海话', '方言与口音', '20250910/qjfmmi/Jada.wav'],
    ['Dylan', '北京晓东', '北京话', '方言与口音', '20250910/ultaxm/Dylan.wav'],
    ['Li', '南京老李', '南京话', '方言与口音', '20250916/frgdes/Li.wav'],
    ['Marcus', '陕西秦川', '陕西话', '方言与口音', '20250910/dwnnrg/Marcus.wav'],
    ['Roy', '闽南阿杰', '闽南语', '方言与口音', '20250910/stsfsz/Roy.wav'],
    ['Peter', '天津李彼得', '天津话', '方言与口音', '20250910/twvnsp/Peter.wav'],
    ['Sunny', '四川晴儿', '四川话 · 甜美', '方言与口音', '20250910/jtrktt/Sunny.wav'],
    ['Eric', '四川程川', '四川话 · 爽朗', '方言与口音', '20250910/qhbznw/Eric.wav'],
    ['Rocky', '粤语阿强', '粤语 · 爽朗', '方言与口音', '20250910/kfxxgp/Rocky.wav'],
    ['Kiki', '粤语阿清', '粤语 · 甜美', '方言与口音', '20250910/qwinef/KiKi.wav'],
    ['Eldric Sage', '沧明子', '沉稳长者', '更多', '20251120/hbvhwj/Eldric+Sage.wav'],
    ['Mia', '乖小妹', '轻柔舒缓', '更多', '20251120/gpvlix/Mia.wav'],
    ['Mochi', '沙小弥', '机灵童声', '更多', '20251120/zapcpe/Mochi.wav'],
    ['Bellona', '燕铮莺', '洪亮清晰', '更多', '20251120/wztwli/Bellona.wav'],
    ['Vincent', '田叔', '沙哑男声', '更多', '20251120/skfrkq/Vincent.wav'],
    ['Bunny', '萌小姬', '甜美动漫风', '更多', '20251120/aswewm/Bunny.wav'],
    ['Neil', '阿闻', '新闻播报', '更多', '20251120/ucmfkt/Neil.wav'],
    ['Elias', '墨讲师', '讲师风格', '更多', '20251120/rhbvqx/Elias.wav'],
    ['Arthur', '徐大爷', '乡间叙事', '更多', '20251120/ynqwyu/Arthur.wav'],
    ['Nini', '邻家妹妹', '软糯女声', '更多', '20251120/lppeba/Nini.wav'],
    ['Seren', '小婉', '轻声助眠', '更多', '20251120/xlksoe/Seren.wav'],
    ['Pip', '顽屁小孩', '调皮童声', '更多', '20251120/gqxoub/Pip.wav'],
    ['Stella', '少女阿月', '活泼少女', '更多', '20251120/azikxr/Stella.wav'],
    ['Bodega', '博德加', '西班牙风格', '更多', '20251120/jxnuap/Bodega.wav'],
    ['Sonrisa', '索尼莎', '拉美风格', '更多', '20251120/uywoxb/Sonrisa.wav'],
    ['Alek', '阿列克', '俄式风格', '更多', '20251120/wtklus/Alek.wav'],
    ['Dolce', '多尔切', '意式风格', '更多', '20251120/pirhim/Dolce.wav'],
    ['Sohee', '素熙', '温柔韩风', '更多', '20251120/wwphft/Sohee.wav'],
    ['Ono Anna', '小野杏', '俏皮日系', '更多', '20251120/mvfbxy/Ono+Anna.wav'],
    ['Lenn', '莱恩', '德式风格', '更多', '20251120/arnzdt/Lenn.wav'],
    ['Emilien', '埃米尔安', '法式风格', '更多', '20251120/qltlde/Emilien.wav'],
    ['Andre', '安德雷', '沉稳男声', '更多', '20251120/hhfogy/Andre.wav'],
    ['Radio Gol', '拉迪奥·戈尔', '赛事解说', '更多', '20251120/vnezxq/Radio+Gol.wav'],
]

export const omniVoices = catalog.map(([id, name, style, group]) => ({ id, name, style, group }))
const samples = new Map(catalog.map(([id, , , , file]) => [id, file]))
const cache = new Map()
const maxBytes = 1024 * 1024

export function knownVoice(id) {
    return samples.has(id)
}

export function selectedVoice(params) {
    const id = params.get('voice')
    return params.size === 1 && knownVoice(id) ? id : null
}

async function loadSample(file) {
    const res = await fetch('https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/' + file, {
        redirect: 'error', signal: AbortSignal.timeout(10_000),
    })
    const mime = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (!res.ok || !['audio/wav', 'audio/x-wav', 'audio/wave', 'application/octet-stream'].includes(mime) ||
        Number(res.headers.get('content-length')) > maxBytes) {
        await res.body?.cancel()
        throw new Error('Invalid preview response')
    }
    const chunks = []
    let size = 0
    for await (const part of res.body) {
        size += part.length
        if (size > maxBytes) throw new Error('Oversized preview')
        chunks.push(part)
    }
    const audio = Buffer.concat(chunks)
    if (audio.toString('latin1', 0, 4) !== 'RIFF' || audio.toString('latin1', 8, 12) !== 'WAVE') {
        throw new Error('Invalid preview audio')
    }
    return audio
}

// Multiple players (and Safari byte-range probes) share one bounded fetch per catalog entry.
function sampleFor(id) {
    if (!cache.has(id)) {
        cache.set(id, loadSample(samples.get(id)).catch(error => {
            cache.delete(id)
            throw error
        }))
    }
    return cache.get(id)
}

export async function serveVoicePreview(request, response, id) {
    if (!knownVoice(id)) return response.writeHead(404).end()
    let audio
    try {
        audio = await sampleFor(id)
    } catch {
        return response.writeHead(502).end()
    }
    if (response.destroyed) return
    const size = audio.length
    const range = request.headers.range
    const headers = { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' }
    if (range) {
        const parts = /^bytes=(\d*)-(\d*)$/.exec(range)
        const start = parts?.[1] ? Number(parts[1]) : Math.max(0, size - Number(parts?.[2] || 0))
        const end = parts?.[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1
        if (start > end) {
            response.writeHead(416, { 'Content-Range': 'bytes */' + size })
            return response.end()
        }
        headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size
        audio = audio.subarray(start, end + 1)
    }
    headers['Content-Length'] = audio.length
    response.writeHead(range ? 206 : 200, headers)
    response.end(request.method === 'HEAD' ? undefined : audio)
}
