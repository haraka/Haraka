import type { EventSink } from '@haraka/core'
import type { SinkModuleContext } from '../../src/index.ts'

/** A third-party sink module: `createSink(ctx)`. */
export function createSink(ctx: SinkModuleContext): EventSink {
  return { name: `kafka-${ctx.root === null ? 'cwd' : 'root'}`, send: async () => undefined }
}
