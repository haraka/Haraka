import { createInProcessNotifier } from 'haraka-suite/store'
import { notifierConformance } from '../../conformance/store/notifier-kit.ts'

notifierConformance('in-process', async () => {
  const notifier = createInProcessNotifier()
  return { publisher: notifier, subscriber: notifier, destroy: async () => {} }
})
