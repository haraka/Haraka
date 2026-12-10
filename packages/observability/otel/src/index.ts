import { otelService } from './service.ts'

export * from './service.ts'
export * from './tracing.ts'

/** What `config/services` resolves for the line `@haraka/otel`. */
export const service = otelService()
