import { fileURLToPath } from 'node:url'
import { createVault } from '../../auth/vault.mjs'
import { createSingleCameraProvider, validCameraSource } from './single-camera.mjs'
import { createOnvifPtz } from './onvif-ptz.mjs'

export { validCameraSource }

const file = fileURLToPath(new URL('../../../runtime/kudouding.dpapi', import.meta.url))
const adapter = fileURLToPath(new URL('../../../adapters/kudouding.py', import.meta.url))
const ptzAdapter = fileURLToPath(new URL('../../../adapters/kudouding_ptz.py', import.meta.url))

export function createKudoudingProvider({ storage = file, vault, launch } = {}) {
    const credentials = () => vault ?? createVault(storage, { kudouding: true })
    const video = createSingleCameraProvider({ storage, credentials, launch, adapter, original: true })
    async function load() {
        const source = (await credentials().load())?.url
        if (!validCameraSource(source)) return null
        const { hostname, username, password } = new URL(source)
        return { host: hostname, username: decodeURIComponent(username), password: decodeURIComponent(password) }
    }
    return { ...video, ptz: createOnvifPtz({ version: video.version, launch, script: ptzAdapter, load, method: 'continuous' }) }
}
