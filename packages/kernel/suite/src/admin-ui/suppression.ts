import { type ApiClient, ApiError, seg } from './api.ts'
import { adminSuppression } from './suppression.i18n.ts'

export type SuppressionReason = 'bounce' | 'complaint' | 'unsubscribe' | 'manual'
export const REASONS: readonly SuppressionReason[] = ['bounce', 'complaint', 'unsubscribe', 'manual']

/** An entry of `/api/v1/suppression` (`haraka/suppression`). */
export interface SuppressionEntry {
  readonly tenant: string | null
  readonly target: string
  readonly reason: SuppressionReason
  readonly source: string
  readonly created: number
  readonly expires: number | null
}

export interface SuppressionFilter {
  readonly tenant: string
  readonly reason?: SuppressionReason | ''
  readonly search?: string
  readonly after?: string
}

export interface ImportResult {
  readonly added: number
  readonly invalid: readonly { readonly line: number; readonly error: string }[]
}

const query = (params: Readonly<Record<string, string | undefined>>) => {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v)
  const s = q.toString()
  return s ? `?${s}` : ''
}

/** `/api/v1/suppression`; `list` is null when config/services has no `suppression` service. */
export class SuppressionApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  async list(f: SuppressionFilter): Promise<{ entries: readonly SuppressionEntry[]; next: string | null } | null> {
    try {
      return await this.#api.get(
        `/suppression${query({ tenant: f.tenant, reason: f.reason, search: f.search, after: f.after })}`,
      )
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null
      throw err
    }
  }
  add = (
    tenant: string,
    entry: { target: string; reason: SuppressionReason; expires?: string },
  ): Promise<SuppressionEntry> => this.#api.post(`/suppression${query({ tenant })}`, entry)
  remove = (tenant: string, target: string): Promise<void> =>
    this.#api.delete(`/suppression/${seg(target)}${query({ tenant })}`)
  import = (tenant: string, csv: string): Promise<ImportResult> =>
    this.#api.json('POST', `/suppression/import${query({ tenant })}`, csv, 'text/csv')
  /** The CSV download, relative to the API base. */
  exportPath = (tenant: string): string => `/suppression/export${query({ tenant })}`
}

/** The import's answer in a sentence. */
export function importSummary(r: ImportResult): string {
  const added = adminSuppression.t('import.added', { count: r.added })
  if (r.invalid.length === 0) return added
  const skipped = adminSuppression.t('import.skipped', { count: r.invalid.length })
  return `${added}; ${skipped}`
}
