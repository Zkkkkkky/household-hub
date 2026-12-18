import sharp from 'sharp'
import { maxImageBytes } from '../aliyun-omni.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'

const unavailable = () => new HomeAssistantError('暂时没有可用的双摄画面，请检查连接。', 503)

// Use only packets delivered after this observation starts. Keep refreshing
// the first row while the other lens connects, including when one is already
// streaming a preview. A stalled lens must not block the live one indefinitely.
async function sample(subscribe, signal) {
    const lenses = [1, 2].map(channel => ({ channel }))
    const done = Promise.withResolvers()
    const release = []
    let timer, due
    function advance() {
        if (lenses.every(lens => lens.closed || lens.second)) return done.resolve()
        if (!due && lenses.every(lens => lens.closed || lens.first)) {
            due = Date.now() + 1000
            clearTimeout(timer)
            timer = setTimeout(done.resolve, 2500)
        }
    }
    function receive(lens, pixels) {
        if (lens.closed) return
        if (!due) {
            lens.first = pixels
            timer ??= setTimeout(() => {
                for (const other of lenses) if (!other.first) other.closed = true
                advance()
            }, 4000)
        } else if (Date.now() >= due && !lens.second) lens.second = pixels
        advance()
    }
    try {
        signal.addEventListener('abort', done.resolve, { once: true })
        for (const lens of lenses) {
            release.push(subscribe(lens.channel, pixels => receive(lens, pixels), () => {
                lens.closed = true
                advance()
            }))
        }
        await done.promise
        return lenses
    } finally {
        signal.removeEventListener('abort', done.resolve)
        for (const finish of release) finish()
        clearTimeout(timer)
    }
}

const tile = { width: 640, height: 360, channels: 3 }
const background = '#000000'

async function decode(bytes) {
    if (!bytes || bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 ||
        bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return
    try {
        return await sharp(bytes, { limitInputPixels: 960 * 720 })
            .resize(tile.width, tile.height, { fit: 'contain', background })
            .removeAlpha().toColourspace('srgb').raw().timeout({ seconds: 3 }).toBuffer()
    } catch {
        // Discard a malformed tile independently. Do not copy untrusted bytes
        // or opaque decoder diagnostics to the model or to the browser.
    }
}

// Columns are ordered by channel, rows by time. Keep missing samples black,
// never duplicate a still or borrow a frame from an earlier observation.
export async function captureTplinkFrames(subscribe, signal, check) {
    const samples = await sample(subscribe, signal)
    check()
    const columns = await Promise.all(samples.map(async ({ channel, first, second }) => ({
        channel, tiles: await Promise.all([decode(first), decode(second)]),
    })))
    check()
    const channels = []
    const layers = []
    for (const { channel, tiles } of columns) {
        if (!tiles.some(Boolean)) continue
        const left = channels.length * tile.width
        channels.push(channel)
        tiles.forEach((input, row) => {
            if (input) layers.push({ input, raw: tile, left, top: row * tile.height })
        })
    }
    if (!channels.length) throw unavailable()
    const raw = { width: tile.width * channels.length, height: tile.height * 2, channels: 3 }
    const sheet = await sharp({ create: { ...raw, background } }).composite(layers).removeAlpha()
        .raw().timeout({ seconds: 3 }).toBuffer()
    for (const [height, quality] of [[720, 78], [576, 66], [432, 55], [360, 45]]) {
        check()
        const jpeg = await sharp(sheet, { raw }).resize({ height }).jpeg({ quality })
            .timeout({ seconds: 3 }).toBuffer()
        check()
        if (jpeg.length <= maxImageBytes) return { jpeg, channels }
    }
    throw unavailable()
}
