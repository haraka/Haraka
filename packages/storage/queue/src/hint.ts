import type { QueueHintTarget, QueueStore } from './store.ts'

/** The IPC message that carries a queue hint from a worker, through the supervisor, to every worker. */
export const QUEUE_HINT = 'haraka:queue:hint'

export interface QueueHintMessage {
  readonly type: typeof QUEUE_HINT
  readonly target: QueueHintTarget
}

export const isQueueHint = (msg: unknown): msg is QueueHintMessage => {
  const m = msg as { type?: unknown; target?: unknown } | null
  return m?.type === QUEUE_HINT && (typeof m.target === 'string' || typeof m.target === 'number')
}

/**
 * Wakes the scheduler for `target` in every process of this install (`QueueStore.hint`). A supervised worker
 * (`HARAKA_WORKER` set) sends it to the supervisor, which passes it to every worker, itself included; a single process
 * calls its own store. A store without `hint` ignores it.
 */
export async function hintQueue(
  store: Pick<QueueStore, 'hint'>,
  target: QueueHintTarget,
  ipc: { readonly env?: NodeJS.ProcessEnv; readonly send?: (msg: QueueHintMessage) => unknown } = {},
): Promise<void> {
  const send = 'send' in ipc ? ipc.send : process.send?.bind(process)
  if ((ipc.env ?? process.env).HARAKA_WORKER !== undefined && send) {
    send({ type: QUEUE_HINT, target })
    return
  }
  await store.hint?.(target)
}
