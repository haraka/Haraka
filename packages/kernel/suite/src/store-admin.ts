import type { AccountId, Cancellable, PrincipalId } from 'haraka/core'
import type { HttpClient } from 'haraka'
import type { DirectoryBackend } from 'haraka/sasl'
import { type MailStoreDriver, type SharingService, StoreError, type StoreService } from '#store'
import type { StoreMaintenance } from './store-maintenance.ts'

export interface StoreAdminOptions {
  readonly driver: MailStoreDriver
  readonly service: StoreService
  readonly sharing: SharingService
  readonly maintenance: StoreMaintenance
  /** The directory may be composed after the store, or not at all: looked up per request. */
  readonly directory: () => DirectoryBackend | undefined
}

/** What `GET /api/v1/store/usage/<principal>` reports of an account. */
export interface AccountUsage {
  /** The pool's bytes: mail and files. */
  readonly used: number
  /** The directory's STORAGE limit; null for none. */
  readonly limit: number | null
  readonly mail: { readonly bytes: number; readonly messages: number }
  /** Live file rows, Trash included. */
  readonly files: { readonly bytes: number; readonly nodes: number }
  /** `files.ini [limits] max_nodes`; null for none. */
  readonly maxNodes: number | null
}

/** Who calls: an operator, or the admin of one tenant. A caller that is neither is a response (401, 403). */
export type UsageCaller = { readonly operator: boolean; readonly tenant: string | null } | Response

export interface StoreUsageOptions {
  readonly directory: () => DirectoryBackend | undefined
  readonly caller: (request: Request, signal: Cancellable, client?: HttpClient) => Promise<UsageCaller>
  readonly usage: (account: AccountId, signal: Cancellable) => Promise<AccountUsage>
}

const answer = (status: number, type: string, detail?: string) =>
  Response.json({ type, ...(detail ? { detail } : {}) }, { status })
const NO_DIRECTORY = 'no directory service: account owners are unknown'

/**
 * The store's admin API under `/api/v1/store` (operators): `haraka store verify` (POST `verify?account=…&repair=true`:
 * mail, the share index, accounts without a principal), `haraka store orphans` (GET `orphans`, DELETE
 * `orphans/:account`), `haraka auth user del` (DELETE `principals/:id/data`), `haraka store gc` (POST
 * `gc?dryRun=true`) and the state of the scheduled jobs (GET `maintenance`).
 */
export function storeAdminRoutes(o: StoreAdminOptions): (request: Request, signal: Cancellable) => Promise<Response> {
  /** Deletes through `SharingService.deletePrincipal`; a legal hold answers 409. */
  async function remove(principal: PrincipalId | null, account: AccountId | null, prefix: string, signal: Cancellable) {
    try {
      await o.sharing.deletePrincipal(principal, account, signal)
    } catch (err) {
      if (!(err instanceof StoreError && err.code === 'STORE_CANNOT')) throw err
      return answer(409, 'conflict', `${prefix}${err.message}`)
    }
    return new Response(null, { status: 204 })
  }

  /**
   * The accounts of `accounts` no principal owns; null without a directory to ask. A failing directory throws, so an
   * unreachable LDAP server never makes its accounts look orphaned.
   */
  async function orphans(accounts: readonly AccountId[], signal: Cancellable): Promise<AccountId[] | null> {
    const directory = o.directory()
    if (!directory?.principalByAccount) return null
    const out: AccountId[] = []
    for (const account of accounts) if (!(await directory.principalByAccount(account, signal))) out.push(account)
    return out
  }

  async function allAccounts(signal: Cancellable) {
    const out: AccountId[] = []
    for await (const page of o.driver.accounts(signal)) out.push(...page)
    return out
  }

  async function deleteData(id: string, request: Request, signal: Cancellable) {
    if (request.method !== 'DELETE') return answer(405, 'method-not-allowed')
    const principal = await o.directory()?.principal(id as PrincipalId, signal)
    if (!principal) return answer(404, 'not-found', `no principal ${id}`)
    return remove(principal.id, principal.account, `cannot delete ${principal.name}: `, signal)
  }

  async function deleteOrphan(account: AccountId, request: Request, signal: Cancellable) {
    if (request.method !== 'DELETE') return answer(405, 'method-not-allowed')
    const directory = o.directory()
    if (!directory?.principalByAccount) return answer(409, 'conflict', NO_DIRECTORY)
    const owner = await directory.principalByAccount(account, signal)
    if (owner) return answer(409, 'conflict', `account ${account} belongs to ${owner.name}`)
    if (!(await allAccounts(signal)).includes(account)) return answer(404, 'not-found', `no account ${account}`)
    return remove(null, account, '', signal)
  }

  async function maintenance(request: Request, signal: Cancellable) {
    if (request.method !== 'GET') return answer(405, 'method-not-allowed')
    const { gc, sweep } = await o.maintenance.status(signal)
    return Response.json({ gc, sweep })
  }

  async function gc(url: URL, request: Request, signal: Cancellable) {
    if (request.method !== 'POST') return answer(405, 'method-not-allowed')
    const dryRun = url.searchParams.get('dryRun') === 'true'
    const done = await o.maintenance.gc(dryRun, signal)
    return done ? Response.json({ ...done, dryRun }) : answer(409, 'conflict', 'a blob GC is running')
  }

  async function verify(url: URL, signal: Cancellable) {
    const accounts = url.searchParams.getAll('account') as AccountId[]
    if (!accounts.length) accounts.push(...(await allAccounts(signal)))
    const mail = []
    for (const account of accounts) {
      const report = await o.service.verify(account, signal).catch((err: unknown) => {
        // every driver's open() answers an unknown account so
        if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return null
        throw err
      })
      if (!report) return answer(404, 'not-found', `no account ${account}`)
      mail.push(...report.problems)
    }
    const index = await o.sharing.verifyIndex(accounts, url.searchParams.get('repair') === 'true', signal)
    return Response.json({ accounts: accounts.length, mail, index, orphans: (await orphans(accounts, signal)) ?? [] })
  }

  return async (request, signal) => {
    const url = new URL(request.url)
    const route = url.pathname.slice('/api/v1/store/'.length)
    const data = /^principals\/([^/]+)\/data$/.exec(route)
    if (data) return deleteData(decodeURIComponent(data[1] as string), request, signal)
    const orphan = /^orphans\/([^/]+)$/.exec(route)
    if (orphan) return deleteOrphan(decodeURIComponent(orphan[1] as string) as AccountId, request, signal)
    if (route === 'orphans') {
      if (request.method !== 'GET') return answer(405, 'method-not-allowed')
      const items = await orphans(await allAccounts(signal), signal)
      return items ? Response.json({ items }) : answer(409, 'conflict', NO_DIRECTORY)
    }
    if (route === 'maintenance') return maintenance(request, signal)
    if (route === 'gc') return gc(url, request, signal)
    if (route !== 'verify') return answer(404, 'not-found')
    if (request.method !== 'POST') return answer(405, 'method-not-allowed')
    return verify(url, signal)
  }
}

/**
 * `GET /api/v1/store/usage/<principal id>` for operators and the admins of the principal's tenant: the account's pool
 * (mail and files) against its limit. Another tenant's principal is 404, as in the directory API.
 */
export function storeUsageRoutes(
  o: StoreUsageOptions,
): (request: Request, signal: Cancellable, client?: HttpClient) => Promise<Response> {
  return async (request, signal, client) => {
    const id = /^\/api\/v1\/store\/usage\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1]
    if (id === undefined) return answer(404, 'not-found')
    if (request.method !== 'GET') return answer(405, 'method-not-allowed')
    const caller = await o.caller(request, signal, client)
    if (caller instanceof Response) return caller
    if (!caller.operator && caller.tenant === null) return answer(403, 'forbidden')
    const principal = await o.directory()?.principal(decodeURIComponent(id) as PrincipalId, signal)
    if (!principal || (!caller.operator && principal.tenant !== caller.tenant)) return answer(404, 'not-found')
    if (principal.account === null) return answer(404, 'not-found', `${principal.name} has no account`)
    return Response.json(await o.usage(principal.account, signal))
  }
}
