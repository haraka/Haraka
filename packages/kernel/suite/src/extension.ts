import { createRequire } from 'node:module'
import { storeDriversExtensionPoint } from '#store'
import { backupContributorsExtensionPoint } from 'haraka/backup'
import type { AnyPluginDefinition } from 'haraka/core'
import type { PackageExtension, SuitePlugin } from 'haraka/extension'
import { SUITE_USAGE, suiteCommands } from './commands.ts'
import { suiteHookTable } from './hooks.ts'
import { dataFilesBackup } from './backup/data-files.ts'
import { directoryBackup } from './auth/backup.ts'
import { blobPackBackup } from './blob-pack/backup.ts'
import { listsBackup } from './lists/backup.ts'
import { retentionArchiveBackup } from './retention/backup.ts'
import { blobFsBackup } from './store-blob-fs-backup.ts'
import { storeSqliteBackup } from './store-sqlite/backup.ts'
import { storeDriverRegistry } from './store-drivers.ts'

/** What the suite keeps on disk, each registered by its owner's file; the generic data files come last. */
const suiteBackupContributors = [
  storeSqliteBackup,
  directoryBackup,
  listsBackup,
  blobPackBackup,
  blobFsBackup,
  retentionArchiveBackup,
  dataFilesBackup,
]

/**
 * The mailbox suite as an extension of `haraka`. Each service and plugin loads its packages when the
 * config names it, so a v3 config dir and the CLI commands load none of them.
 */
export const suite: PackageExtension = {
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
    const backups = registry.extensionPoint('haraka-suite', ['haraka'], backupContributorsExtensionPoint)
    for (const c of suiteBackupContributors) backups.add(c)
    return {
      store: async (c) => (await import('./store-service.ts')).storeService(c, drivers),
      deliver: async (c) => (await import('./deliver-service.ts')).deliverService(c),
      lists: async (c) => (await import('./lists-service.ts')).listsService(c),
      'bulk-events': async (c) => (await import('./bulk-events-service.ts')).bulkEventsService(c),
      'bulk-inject': async (c) => (await import('./bulk-inject-service.ts')).bulkInjectService(c),
      auth: async (c) => (await import('#auth')).service(c),
      'dkim-keys': async (c) => (await import('#onboard/dkim-service')).service(c),
      onboard: async (c) => (await import('#onboard')).service(c),
      autoconfig: async (c) => (await import('#autoconfig')).service(c),
      webmail: async (c) => (await import('#webmail')).service(c),
      'admin-ui': async (c) => (await import('#admin-ui')).service(c),
      imap: async (c) => (await import('#imap')).service(c),
      pop3: async (c) => (await import('#pop3')).service(c),
      jmap: async (c) => (await import('#jmap')).service(c),
      managesieve: async (c) => (await import('#managesieve')).service(c),
      mcp: async (c) => (await import('#mcp')).service(c),
      // CalDAV with the recurrence expander (expand, free-busy, time ranges beyond the index window); JMAP defaults to it
      dav: async (c) => {
        const [{ davService }, { recurrenceExpander }] = await Promise.all([import('#dav'), import('#groupware')])
        return davService({ expander: recurrenceExpander })(c)
      },
    }
  },
  listeners: async (service, loader) => (await import('./listeners.ts')).suiteListeners(service, loader),
  async beforeWorkers({ loader, root, services, log }) {
    if (!services.includes('store')) return null
    const shared = await (await import('./store-service.ts')).startSharedStore(loader, root, log)
    return () => shared.close()
  },
}
