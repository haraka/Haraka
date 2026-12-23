import type { ApiClient } from './api.ts'
import { relativeTime } from './format.ts'
import { seg } from './api.ts'
import { formatBytes } from './validate.ts'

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

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/** The rows of an account's usage: the whole pool against its limit, then what mail and files each hold. */
export function usageRows(u: StorageUsage): { readonly label: string; readonly value: string }[] {
  const nodes = plural(u.files.nodes, 'item', 'items')
  return [
    {
      label: 'Used',
      value:
        u.limit === null ? `${formatBytes(u.used)} (no limit)` : `${formatBytes(u.used)} of ${formatBytes(u.limit)}`,
    },
    {
      label: 'Mail',
      value: `${formatBytes(u.mail.bytes)}, ${plural(u.mail.messages, 'message', 'messages')}`,
    },
    {
      label: 'Files',
      value: `${formatBytes(u.files.bytes)}, ${u.maxNodes === null ? nodes : `${nodes} of ${u.maxNodes.toLocaleString('en-US')}`}`,
    },
  ]
}

/** A job counts as failing when its latest run failed. */
export const jobFailing = (j: JobHealth): boolean => j.lastError !== null

/** One sentence for a job's state: never run, last success, or the failure with the last success. */
export function jobText(j: JobHealth, now: number): string {
  if (j.intervalMs === 0) return 'Turned off'
  if (j.lastRunAt === null) return 'Has not run yet'
  const ran = relativeTime(j.lastRunAt, now)
  if (j.lastError === null) return `Ran ${ran}`
  const ok = j.lastOkAt === null ? 'never succeeded' : `last succeeded ${relativeTime(j.lastOkAt, now)}`
  return `Failed ${ran}: ${j.lastError} (${ok})`
}
