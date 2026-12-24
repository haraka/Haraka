import type { ApiClient } from './api.ts'
import { relativeTime } from './format.ts'
import { seg } from './api.ts'
import { formatBytes } from './validate.ts'
import { adminStorage } from './storage.i18n.ts'

/** `GET /api/v1/store/usage/:principalId`: what one account uses of its storage quota. */
export interface StorageUsage {
  /** Mail and files together: the pool the quota limits. */
  readonly used: number
  /** The principal's storage quota; null = unlimited. */
  readonly limit: number | null
  readonly mail: { readonly bytes: number; readonly messages: number }
  /** Live file rows, Trash included. */
  readonly files: { readonly bytes: number; readonly nodes: number }
  /** `files.ini [limits] max_nodes`; null = none. */
  readonly maxNodes: number | null
}

/** One background job of the store: the blob garbage collection (`gc`), the Trash sweep (`sweep`) or the backup. */
export interface JobHealth {
  /** ms; null before the first run. */
  readonly lastRunAt: number | null
  readonly lastOkAt: number | null
  readonly lastError: string | null
  /** ms between runs; 0: the job is off. */
  readonly intervalMs: number
}

/** `GET /api/v1/store/maintenance` (operators). */
export interface Maintenance {
  readonly gc: JobHealth
  readonly sweep: JobHealth
  /** Present for a store that keeps files a backup covers. */
  readonly backup?: JobHealth
}

export class StorageApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  usage = (principal: string): Promise<StorageUsage> => this.#api.get(`/store/usage/${seg(principal)}`)
  maintenance = (): Promise<Maintenance> => this.#api.get('/store/maintenance')
}

/** The rows of an account's usage: the whole pool against its limit, then what mail and files each hold. */
export function usageRows(u: StorageUsage): { readonly label: string; readonly value: string }[] {
  const t = adminStorage.t
  const size = formatBytes
  return [
    {
      label: t('usage.used'),
      value:
        u.limit === null
          ? t('usage.unlimited', { used: size(u.used) })
          : t('usage.limited', { used: size(u.used), limit: size(u.limit) }),
    },
    { label: t('usage.mail'), value: t('usage.mailValue', { size: size(u.mail.bytes), count: u.mail.messages }) },
    {
      label: t('usage.files'),
      value:
        u.maxNodes === null
          ? t('usage.filesValue', { size: size(u.files.bytes), count: u.files.nodes })
          : t('usage.filesValueOf', { size: size(u.files.bytes), count: u.files.nodes, max: u.maxNodes }),
    },
  ]
}

/** A job counts as failing when its latest run failed. */
export const jobFailing = (j: JobHealth): boolean => j.lastError !== null

/** One sentence for a job's state: never run, last success, or the failure with the last success. */
export function jobText(j: JobHealth, now: number): string {
  if (j.intervalMs === 0) return adminStorage.t('job.off')
  if (j.lastRunAt === null) return adminStorage.t('job.never')
  const when = relativeTime(j.lastRunAt, now)
  if (j.lastError === null) return adminStorage.t('job.ran', { when })
  const error = j.lastError
  if (j.lastOkAt === null) return adminStorage.t('job.failed.neverOk', { when, error })
  return adminStorage.t('job.failed.lastOk', { when, error, ok: relativeTime(j.lastOkAt, now) })
}
