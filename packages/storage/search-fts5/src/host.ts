import type { Located } from '@haraka/store'
import { createFts5SearchIndex } from './index.ts'

type Call = { readonly id: number; readonly method: string; readonly args: readonly unknown[] }

/** The IPC side of `process` the host uses. */
export interface HostPort {
  readonly connected?: boolean
  on(event: 'message', listener: (call: Call) => void): unknown
  send?(message: unknown, cb?: (err: Error | null) => void): unknown
}

/** The search process: serves one FTS5 index directory over the IPC channel its parent forked it with. */
export function runFts5Host(dir: string, port: HostPort): void {
  const index = createFts5SearchIndex({ dir })
  const handlers: Record<string, (...args: never[]) => Promise<unknown>> = {
    apply: index.apply,
    watermark: index.watermark,
    reset: index.reset,
    close: index.close,
    async candidates(...args: Parameters<typeof index.candidates>) {
      const pages: Located[][] = []
      for await (const page of index.candidates(...args)) pages.push([...page])
      return pages
    },
  }
  const reply = (message: unknown) => {
    if (port.connected === false) return
    try {
      port.send?.(message, () => undefined)
    } catch {
      // IPC channel disconnected while the call ran
    }
  }
  port.on('message', async ({ id, method, args }: Call) => {
    try {
      const fn = Object.hasOwn(handlers, method) ? handlers[method] : undefined
      if (!fn) throw new Error(`unknown search IPC method '${method}'`)
      const value = await (fn as (...a: unknown[]) => Promise<unknown>)(...args)
      reply({ id, value })
    } catch (err) {
      reply({ id, error: (err as Error).message })
    }
  })
}

if (import.meta.main) runFts5Host(process.argv[2] as string, process)
