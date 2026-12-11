import { createIpcNotifierHub } from '../../../src/notify/index.ts'

/** The supervisor stand-in: runs the hub until killed. */
if (import.meta.main) {
  await createIpcNotifierHub(JSON.parse(process.argv[2] as string))
  // a test that failed before killing it leaves the hub behind, listening forever
  process.on('disconnect', () => process.exit())
  process.send?.({ ready: true })
}
