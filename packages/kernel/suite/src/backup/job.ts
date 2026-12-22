import { backupContributorsRef } from 'haraka/backup'
import { readSmtpConfig } from 'haraka/config'
import { directoryServiceRef } from 'haraka/sasl'
import type { KeyValueStore } from 'haraka/core'
import { dkimKeyStoreRef } from 'haraka/outbound'
import type { ServiceContext } from 'haraka'
import { operatorRecipients } from '../onboard/dnsbl-mail.ts'
import type { MaintenanceOptions } from '../store-maintenance.ts'
import { queueSystemMail, systemMessageId } from '../system-mail.ts'
import { type AlertState, backupNotice, createBackupAlerts } from './alerts.ts'
import type { backupConfigShape } from './config.ts'
import { openDest } from './dest.ts'
import { configuredDrivers } from './drivers.ts'
import { runBackup } from './engine.ts'
import { enterGc } from './lock.ts'
import type { StoreSettings } from './settings.ts'
import type { Infer } from '@haraka/config/schema'

export type BackupSettings = Infer<typeof backupConfigShape>['backup']

const ALERT_KEY = 'store.maintenance.backup.alert'

/**
 * The scheduled backup as the store maintenance runs it, and the garbage collection's step into the backup lock. The
 * job exists when the install has a root and a driver that keeps data; it is off (interval 0) without `[backup] dest`.
 */
export function backupMaintenance(
  ctx: ServiceContext,
  o: {
    readonly store: StoreSettings
    readonly backup: BackupSettings
    readonly root: string
    readonly kv: () => KeyValueStore | undefined
    readonly now?: () => number
  },
): { readonly backup: NonNullable<MaintenanceOptions['backup']>; readonly enter: () => ReturnType<typeof enterGc> } {
  const now = o.now ?? Date.now
  const log = ctx.log.child({ scope: 'admin', origin: 'backup' })
  let local: AlertState | null = null
  const alerts = createBackupAlerts({
    alertAfterMs: o.backup.alert_after,
    now,
    log,
    state: {
      async load() {
        const shared = await o
          .kv()
          ?.get(ALERT_KEY)
          .catch(() => null)
        return shared ? (JSON.parse(shared) as AlertState) : local
      },
      async save(state) {
        local = state
        await o
          .kv()
          ?.set(ALERT_KEY, JSON.stringify(state))
          .catch(() => undefined)
      },
    },
    async send(kind, detail) {
      const postmaster =
        (await readSmtpConfig(ctx.config)).main.postmaster?.replace(/^<|>$/g, '') || `postmaster@${ctx.me}`
      const to = await operatorRecipients(ctx.services.find(directoryServiceRef)?.admin, postmaster)
      const keys = ctx.services.find(dkimKeyStoreRef)
      const message = backupNotice({
        me: ctx.me,
        to,
        kind,
        detail,
        date: new Date(now()),
        messageId: systemMessageId('backup', ctx.me, now()),
      })
      await queueSystemMail({ me: ctx.me, services: ctx.services, ...(keys ? { keys } : {}) }, to, message)
    },
  })
  return {
    enter: () => enterGc(o.root, now),
    backup: {
      intervalMs: o.backup.dest === '' ? 0 : o.backup.interval,
      alertAfterMs: o.backup.alert_after,
      watch: o.backup.dest === '' || o.backup.interval === 0 ? async () => undefined : alerts,
      async run(signal) {
        const summary = await runBackup({
          root: o.root,
          context: { config: ctx.config, log },
          dest: openDest(o.backup.dest, o.store.s3),
          contributors: ctx.services.get(backupContributorsRef).list(),
          drivers: await configuredDrivers(ctx.config),
          skip: o.backup.skip,
          keep: o.backup.keep,
          log,
          now,
          ...(signal ? { signal } : {}),
        })
        return { date: summary.date, bytes: summary.bytesCopied, pruned: summary.pruned.length }
      },
    },
  }
}
