import type { Notifier } from '#store'
import { createIpcNotifier, createRedisNotifier } from '../../../src/notify/index.ts'
import { fromWire, toWire } from '../../../src/notify/subscriptions.ts'

/** A protocol process stand-in: subscribes and publishes on the parent's command, reports what it receives. */
if (import.meta.main) {
  const config = JSON.parse(process.argv[2] as string)
  const notifier: Notifier =
    config.driver === 'ipc'
      ? createIpcNotifier({ ...config.options, minDelayMs: 20, maxDelayMs: 200 })
      : createRedisNotifier({ ...config.options, minDelayMs: 20, maxDelayMs: 200 })
  process.on('message', async (m: { op: string; account?: string; beacon?: never }) => {
    if (m.op === 'sub')
      notifier.subscribe(m.account as never, { type: 'account' }, (b) => process.send?.({ got: toWire(b) }))
    if (m.op === 'pub') await notifier.publish(fromWire(m.beacon as never))
    if (m.op === 'close') {
      await notifier.close()
      process.disconnect()
    }
  })
  // a test that failed before `close` leaves its peers behind; the redis driver would reconnect forever
  process.on('disconnect', () => process.exit())
  process.send?.({ ready: true })
}
