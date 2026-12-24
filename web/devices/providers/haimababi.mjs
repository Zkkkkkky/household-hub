import { fileURLToPath } from 'node:url'
import { createVault } from '../../auth/vault.mjs'
import { createSingleCameraProvider } from './single-camera.mjs'

export { createSingleCameraProvider, validCameraSource } from './single-camera.mjs'

const file = fileURLToPath(new URL('../../../runtime/haimababi.dpapi', import.meta.url))
const adapter = fileURLToPath(new URL('../../../adapters/haimababi.py', import.meta.url))

export function createHaimababiProvider({ storage = file, vault, launch } = {}) {
    const credentials = () => vault ?? createVault(storage, { haimababi: true })
    return createSingleCameraProvider({ storage, credentials, launch, adapter })
}
