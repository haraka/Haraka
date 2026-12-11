import type { EventSink } from '#core'
import type { SinkModuleContext } from '../../../src/bulk-events/index.ts'

/** A third-party sink module: `createSink(ctx)`. */
export function createSink(ctx: SinkModuleContext): EventSink {
  return { name: `kafka-${ctx.root === null ? 'cwd' : 'root'}`, send: async () => undefined }
}
