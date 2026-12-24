import { createSingleCamera } from './single-camera.mjs'

export { createSingleCamera }

export function createHaimababiCamera(options) {
    return createSingleCamera(options, 'haimababi', '海马爸比')
}
