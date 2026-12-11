import { otelService } from './service.ts'

export * from './service.ts'
export * from './tracing.ts'

/** The factory of the `otel` service (`config/services`). */
export const service = otelService()
