import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { matches, modelDir, modelFiles, modelName, verifyModel } from './voice-model.mjs'

const root = dirname(modelDir)
const url = `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${modelName}.tar.bz2`
const archiveHash = '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e'

async function install() {
    if (existsSync(modelDir)) {
        await verifyModel(modelDir)
        return console.log('SenseVoice 已安装，文件校验通过。')
    }
    mkdirSync(root, { recursive: true })
    const staging = mkdtempSync(join(root, '.install-'))
    const options = { cwd: staging, stdio: 'inherit', windowsHide: true }
    try {
        execFileSync('curl', ['-q', '--proto', '=https', '-fL', '--retry', '2', '--connect-timeout', '15',
            '--max-time', '600', '-o', 'model.tar.bz2', url], options)
        if (!await matches(join(staging, 'model.tar.bz2'), archiveHash)) throw new Error('SenseVoice 压缩包 SHA-256 校验失败。')
        execFileSync('tar', ['-xjf', 'model.tar.bz2', ...Object.keys(modelFiles).map(file => `${modelName}/${file}`)], options)
        await verifyModel(join(staging, modelName))
        if (existsSync(modelDir)) throw new Error('安装期间模型目录已创建，未覆盖。请重新运行校验。')
        renameSync(join(staging, modelName), modelDir)
        console.log('SenseVoice 已安装到 runtime/voice。')
    } finally {
        rmSync(staging, { recursive: true, force: true })
    }
}

install().catch(error => {
    console.error(error.message)
    process.exitCode = 1
})
