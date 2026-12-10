import { createRequire } from 'node:module'
import { storeDriversExtensionPoint } from '@haraka/store'
import type { AnyPluginDefinition } from '@haraka/core'
import type { HarakaExtension, SuitePlugin } from 'haraka/extension'
import { SUITE_USAGE, suiteCommands } from './commands.ts'
import { suiteHookTable } from './hooks.ts'
import { storeDriverRegistry } from './store-drivers.ts'

/**
 * The mailbox suite as an extension of `haraka`. Each service and plugin loads its packages when the
 * config names it, so a v3 config dir and the CLI commands load none of them.
 */
export const suite: HarakaExtension = {
  name: 'haraka-suite',
  version: (createRequire(import.meta.url)('../package.json') as { version: string }).version,
  hooks: suiteHookTable,
  plugins: {
    junk_classify: async () => (await import('@haraka/deliver')).junkClassify,
    imip: async () => (await import('@haraka/dav')).imipPlugin,
    rspamd_learn: async () => (await import('./rspamd-learn.ts')).rspamdLearn,
  } satisfies Readonly<Record<SuitePlugin, () => Promise<AnyPluginDefinition>>>,
  commands: suiteCommands,
  usage: SUITE_USAGE,
  boot(registry) {
    const drivers = storeDriverRegistry()
    registry.publish('haraka', storeDriversExtensionPoint, {
      mailStore: (name, create) => void drivers.mailStore.set(name, create),
      blobStore: (name, create) => void drivers.blobStore.set(name, create),
      searchIndex: (name, create) => void drivers.searchIndex.set(name, create),
      notifier: (name, create) => void drivers.notifier.set(name, create),
    })
    return {
      store: async (c) => (await import('./store-service.ts')).storeService(c, drivers),
      deliver: async (c) => (await import('./deliver-service.ts')).deliverService(c),
      lists: async (c) => (await import('./lists-service.ts')).listsService(c),
      'bulk-events': async (c) => (await import('./bulk-events-service.ts')).bulkEventsService(c),
      'bulk-inject': async (c) => (await import('./bulk-inject-service.ts')).bulkInjectService(c),
      // CalDAV with the recurrence expander (expand, free-busy, time ranges beyond the index window); @haraka/jmap defaults to it
      '@haraka/dav': async (c) => {
        const [{ davService }, { recurrenceExpander }] = await Promise.all([
          import('@haraka/dav'),
          import('@haraka/groupware'),
        ])
        return davService({ expander: recurrenceExpander })(c)
      },
    }
  },
  async beforeWorkers({ loader, root, services, log }) {
    if (!services.includes('store')) return null
    const shared = await (await import('./store-service.ts')).startSharedStore(loader, root, log)
    return () => shared.close()
  },
}
