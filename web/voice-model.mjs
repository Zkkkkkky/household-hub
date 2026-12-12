import { createHash } from 'node:crypto'
import { createReadStream, lstatSync } from 'node:fs'
import { join } from 'node:path'

export const modelName = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17'
export const modelDir = join(import.meta.dirname, '../runtime/voice', modelName)
export const modelFiles = {
    'model.int8.onnx': 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
    'tokens.txt': 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    LICENSE: '221c6df10b0931a5629adad671ea48fb7747e034c414b6d2bfa275bc3dd4ea17',
}

export async function matches(file, expected) {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    return hash.digest('hex') === expected
}

export async function verifyModel(dir) {
    for (const [file, hash] of Object.entries(modelFiles)) {
        if (!await matches(join(dir, file), hash)) {
            const hint = dir === modelDir ? `请先备份并移走 runtime/voice/${modelName} 后重试。` : '请重新安装。'
            throw new Error(`模型文件 ${file} 缺失或校验失败。${hint}`)
        }
    }
}
