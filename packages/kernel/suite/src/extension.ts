import { createRequire } from 'node:module'
import { storeDriversExtensionPoint } from '#store'
import type { AnyPluginDefinition } from 'haraka/core'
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
    junk_classify: async () => (await import('#deliver')).junkClassify,
    imip: async () => (await import('#dav')).imipPlugin,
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
      // config/services names these services by the packages they were published as, as quickstart writes them
      '@haraka/auth': async (c) => (await import('#auth')).service(c),
      '@haraka/onboard/dkim': async (c) => (await import('#onboard/dkim-service')).service(c),
      '@haraka/onboard': async (c) => (await import('#onboard')).service(c),
      '@haraka/autoconfig': async (c) => (await import('#autoconfig')).service(c),
      '@haraka/webmail': async (c) => (await import('#webmail')).service(c),
      '@haraka/admin-ui': async (c) => (await import('#admin-ui')).service(c),
      '@haraka/imap': async (c) => (await import('#imap')).service(c),
      '@haraka/pop3': async (c) => (await import('#pop3')).service(c),
      '@haraka/jmap': async (c) => (await import('#jmap')).service(c),
      '@haraka/managesieve': async (c) => (await import('#managesieve')).service(c),
      '@haraka/mcp': async (c) => (await import('#mcp')).service(c),
      // CalDAV with the recurrence expander (expand, free-busy, time ranges beyond the index window); JMAP defaults to it
      '@haraka/dav': async (c) => {
        const [{ davService }, { recurrenceExpander }] = await Promise.all([import('#dav'), import('#groupware')])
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
