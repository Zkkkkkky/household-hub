import { createKudoudingProvider } from './devices/providers/kudouding.mjs'
import { runCameraSettings } from './haimababi-settings.mjs'

// The local entry point selects the vault. Never accept a provider or path from stdin.
if (import.meta.main) await runCameraSettings(createKudoudingProvider())
