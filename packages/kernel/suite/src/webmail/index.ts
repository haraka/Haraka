import { webmailService } from './service.ts'

export { type RuntimeConfig, type WebmailConfig, webmailConfigShape } from './config.ts'
export { DEFAULT_ASSETS, type WebmailServiceOptions, webmailService } from './service.ts'

/** The factory `config/services` loads for the line `haraka-suite/webmail`. */
export const service = webmailService()
