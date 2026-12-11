import { adminUiService } from './service.ts'

export { type AdminConfig, adminConfigShape, type RuntimeConfig } from './config.ts'
export { type AdminUiServiceOptions, adminUiService, DEFAULT_ASSETS } from './service.ts'

/** The factory `config/services` loads for the line `haraka-suite/admin-ui`. */
export const service = adminUiService()
