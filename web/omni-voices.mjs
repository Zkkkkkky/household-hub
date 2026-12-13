// Qwen3.8-Omni-Flash-Realtime voices with official playback samples.
// https://help.aliyun.com/zh/model-studio/omni-voice-list
const catalog = [
    ['Tina', '甜甜', '暖甜亲切', '日常', '6a4b3c2d1e0f9f79.mp3'],
    ['Maia', '四月', '知性自然', '日常', '6a4b3c2d1e0f9f76.mp3'],
    ['Serena', '苏瑶', '温柔女声', '日常', '6a4b3c2d1e0f9f77.mp3'],
    ['Katerina', '卡捷琳娜', '成熟御姐', '日常', '6a4b3c2d1e0f9f7c.mp3'],
    ['Liora Mira', '清欢', '柔和日常', '日常', '6a4b3c2d1e0f9f7f.mp3'],
    ['Zane', '泽恩', '低沉磁性', '日常', '6a4b3c2d1e0f9f7d.mp3'],
    ['Theo Calm', '予安', '沉稳平和', '日常', '6a4b3c2d1e0f9f70.mp3'],
    ['Raymond', '林川野', '清亮男声', '日常', '6a4b3c2d1e0f9f7e.mp3'],
    ['Mia', '舒然', '轻柔舒缓', '日常', '6a4b3c2d1e0f9f72.mp3'],
    ['Ryan', '甜茶', '节奏鲜明', '日常', '6a4b3c2d1e0f9f73.mp3'],
    ['Cici', '绵绵', '活泼软糯', '日常', '6a4b3c2d1e0f9f71.mp3'],
    ['Evan', '江晨', '青春男声', '日常', '6a4b3c2d1e0f9f75.mp3'],
    ['Qiao', '小乔妹', '俏皮灵动', '日常', '6a4b3c2d1e0f9f74.mp3'],
    ['Momo', '茉兔', '活泼逗趣', '日常', '6a4b3c2d1e0f9c8b.mp3'],
    ['Sunny', '四川晴儿', '四川话 · 甜美', '方言与口音', '6a4b3c2d1e0f9c82.mp3'],
    ['Eric', '四川程川', '四川话 · 爽朗', '方言与口音', '6a4b3c2d1e0f9c80.mp3'],
    ['Dylan', '北京晓东', '北京话', '方言与口音', '6a4b3c2d1e0f9c81.mp3'],
    ['Peter', '天津李彼得', '天津话', '方言与口音', '6a4b3c2d1e0f9c87.mp3'],
    ['Marcus', '陕西秦川', '陕西话', '方言与口音', '6a4b3c2d1e0f9c85.mp3'],
    ['Li', '南京老李', '南京话', '方言与口音', '6a4b3c2d1e0f9c84.mp3'],
    ['Rocky', '粤语阿强', '粤语 · 爽朗', '方言与口音', '6a4b3c2d1e0f9c9b.mp3'],
    ['Kiki', '粤语阿清', '粤语 · 甜美', '方言与口音', '6a4b3c2d1e0f9c9a.mp3'],
    ['Cindy', '林欣宜', '台湾口音', '方言与口音', '6a4b3c2d1e0f9f78.mp3'],
    ['Angel', '安琪', '台湾口音', '方言与口音', '6a4b3c2d1e0f9c89.mp3'],
    ['Wil', '伟伦', '港台口音', '方言与口音', '6a4b3c2d1e0f9c8a.mp3'],
    ['Li Cassian', '李公公', '戏剧感', '更多', '6a4b3c2d1e0f9c88.mp3'],
    ['Joyner', '阿逗', '喜剧感', '更多', '6a4b3c2d1e0f9c8f.mp3'],
    ['Gold', '金爷', '说唱风格', '更多', '6a4b3c2d1e0f9c8e.mp3'],
    ['Jennifer', '詹妮弗', '美式女声', '更多', '6a4b3c2d1e0f9c8d.mp3'],
    ['Aiden', '艾登', '美式男声', '更多', '6a4b3c2d1e0f9c8c.mp3'],
    ['Mione', '敏儿', '英式风格', '更多', '6a4b3c2d1e0f9c83.mp3'],
    ['Joseph Chen', '阿樸伯', '南洋风格', '更多', '6a4b3c2d1e0f9c86.mp3'],
    ['Sohee', '素熙', '温柔开朗', '更多', '6a4b3c2d1e0f9c99.mp3'],
    ['Eliška', '艾莉卡', '细腻柔和', '更多', '6a4b3c2d1e0f9c98.mp3'],
    ['Alek', '阿列克', '个性鲜明', '更多', '6a4b3c2d1e0f9c9f.mp3'],
    ['Arda', '阿尔达', '自然温暖', '更多', '6a4b3c2d1e0f9c9e.mp3'],
    ['Dolce', '多尔切', '意式风格', '更多', '6a4b3c2d1e0f9c9d.mp3'],
    ['Lenn', '莱恩', '冷静理性', '更多', '6a4b3c2d1e0f9c9c.mp3'],
    ['Ono Anna', '小野杏', '俏皮自然', '更多', '6a4b3c2d1e0f9c93.mp3'],
    ['Sonrisa', '索尼莎', '热情明快', '更多', '6a4b3c2d1e0f9c92.mp3'],
    ['Bodega', '博德加', '热情男声', '更多', '6a4b3c2d1e0f9c91.mp3'],
    ['Andre', '安德雷', '沉稳男声', '更多', '6a4b3c2d1e0f9c90.mp3'],
    ['Radio Gol', '拉迪奥·戈尔', '赛事解说', '更多', '6a4b3c2d1e0f9c97.mp3'],
    ['Rizky', '阿力', '青年男声', '更多', '6a4b3c2d1e0f9c96.mp3'],
    ['Roya', '萝雅', '轻快自在', '更多', '6a4b3c2d1e0f9c95.mp3'],
    ['Hana', '阿幸', '成熟亲和', '更多', '6a4b3c2d1e0f9c94.mp3'],
    ['Jakub', '雅克', '文艺男声', '更多', '6a4b3c2d1e0f9cab.mp3'],
    ['Griet', '海娜·荷兰', '荷兰风格', '更多', '6a4b3c2d1e0f9caa.mp3'],
    ['Marina', '玛丽娜', '年轻女声', '更多', '6a4b3c2d1e0f9ca9.mp3'],
    ['Siiri', '西芮', '舒缓细腻', '更多', '6a4b3c2d1e0f9ca8.mp3'],
    ['Ingrid', '林恩', '挪威风格', '更多', '6a4b3c2d1e0f9caf.mp3'],
    ['Sigga', '海娜·冰岛', '冰岛风格', '更多', '6a4b3c2d1e0f9cae.mp3'],
    ['Bea', '雅娜', '甜美女声', '更多', '6a4b3c2d1e0f9cad.mp3'],
    ['Chloe', '思怡', '干练女声', '更多', '6a4b3c2d1e0f9cac.mp3'],
    ['Emilien', '埃米尔安', '法式风格', '更多', '6a4b3c2d1e0f9ca3.mp3'],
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
    const res = await fetch('https://g-adoc.alcasset.com/media/maas_docs/sfm-cn/common/audios/' + file, {
        redirect: 'error', signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok || res.headers.get('content-type')?.split(';')[0] !== 'audio/mpeg' ||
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
    if (audio.toString('ascii', 0, 3) !== 'ID3' && !(audio[0] === 255 && (audio[1] & 224) === 224)) {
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
    const headers = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' }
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
