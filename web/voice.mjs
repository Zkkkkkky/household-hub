import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { modelDir, verifyModel } from './voice-model.mjs'

const sampleRate = 16000
const maxBytes = 30 * sampleRate * 2

export function voiceError(status, message) {
    return Object.assign(new Error(message), { status })
}

async function loadRecognizer(directory) {
    // Never pass a partial or damaged model to the native decoder.
    await verifyModel(directory)
    const { default: sherpa } = await import('sherpa-onnx-node')
    return sherpa.OfflineRecognizer.createAsync({
        modelConfig: {
            senseVoice: { model: join(directory, 'model.int8.onnx'), language: 'zh', useInverseTextNormalization: 1 },
            tokens: join(directory, 'tokens.txt'),
            numThreads: 2,
            provider: 'cpu',
        },
    })
}

// The dashboard sends mono signed 16-bit little-endian PCM.
export async function readVoicePcm(request) {
    if (request.headers['content-type'] !== 'audio/pcm;rate=16000;channels=1') {
        throw voiceError(415, '请使用 16 kHz 单声道 PCM 录音。')
    }
    const tooLong = () => voiceError(413, '每次录音最长 30 秒。')
    if (Number(request.headers['content-length']) > maxBytes) throw tooLong()
    const chunks = []
    let size = 0
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > maxBytes) {
            request.resume()
            throw tooLong()
        }
        chunks.push(chunk)
    }
    return validateVoicePcm(Buffer.concat(chunks))
}

export function validateVoicePcm(pcm) {
    if (!Buffer.isBuffer(pcm) || pcm.length % 2 || pcm.length < sampleRate / 2) {
        throw voiceError(400, '录音太短或不完整，请再说一次。')
    }
    if (pcm.length > maxBytes) throw voiceError(413, '每次录音最长 30 秒。')
    // Recognizers can return words even for digital silence.
    let audible = 0
    for (let i = 0; i < pcm.length && audible < 320; i += 2) {
        if (Math.abs(pcm.readInt16LE(i)) > 0.005 * 32768) audible++
    }
    if (audible < 320) throw voiceError(422, '没有听到声音，请靠近麦克风重试。')
    return pcm
}

export function createVoiceInput({ directory = modelDir, load = loadRecognizer } = {}) {
    let recognizer
    let busy = false
    function configured() {
        return existsSync(join(directory, 'model.int8.onnx')) && existsSync(join(directory, 'tokens.txt'))
    }

    async function transcribe(request) {
        if (!configured()) throw voiceError(503, '尚未安装本机语音模型，请查看项目 README。')
        const pcm = await readVoicePcm(request)
        if (busy) throw voiceError(429, '管家正在识别另一段录音，请稍后再试。')
        busy = true
        let result
        try {
            recognizer ??= await load(directory)
            const samples = new Float32Array(pcm.length / 2)
            for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768
            const stream = recognizer.createStream()
            stream.acceptWaveform({ sampleRate, samples })
            result = await recognizer.decodeAsync(stream)
        } catch {
            throw voiceError(503, '本机语音识别暂不可用，请检查语音模型和看板依赖。')
        } finally {
            busy = false
        }
        const text = result?.text?.trim()
        if (!text || !/[\p{L}\p{N}]/u.test(text) || (result.event && !result.event.includes('<|Speech|>'))) {
            throw voiceError(422, '没有听清，请再说一次。')
        }
        return { text }
    }
    return { configured, transcribe }
}
