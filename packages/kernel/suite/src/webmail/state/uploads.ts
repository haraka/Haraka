import { fileErrorText, safeText, truncate, validateName } from '../files.ts'
import { currentLocale, formatPercent } from 'haraka/i18n'
import { formatSize } from '../format.ts'
import { type JmapClient, JmapError } from '../jmap/client.ts'
import type { FileNodeCapability, Id, SetError, UploadResponse } from '../jmap/types.ts'
import type { CommitEntry, CommitResult } from './files.ts'
import { errorText } from './mail.ts'
import { Store } from './store.ts'
import { uploadText } from './uploads.i18n.ts'

export type UploadState = 'queued' | 'uploading' | 'committing' | 'done' | 'conflict' | 'error' | 'refused' | 'canceled'

export interface UploadItem {
  readonly id: number
  readonly accountId: Id
  readonly parentId: Id | null
  readonly file: File
  /** NFC, as the server takes it. */
  readonly name: string
  readonly size: number
  readonly state: UploadState
  /** 0 to 1. */
  readonly progress: number
  /** The bytes are on the server: a retry repeats only the commit. */
  readonly blobId?: Id
  readonly error?: string
  /** The node that holds the name (`conflict`). */
  readonly existingId?: Id
  readonly attempts: number
  /** Why the last attempt failed, for `resume`. */
  readonly cause?: 'network'
  readonly mode: 'rename' | 'replace' | null
}

export interface UploadTarget {
  readonly accountId: Id
  readonly parentId: Id | null
}

export interface UploaderDeps {
  clientFor(accountId: Id): JmapClient
  /** Creates the nodes of uploaded blobs (the files model of the account). */
  commit(accountId: Id, entries: readonly CommitEntry[]): Promise<CommitResult[]>
  /** The name rules of the account. */
  nameLimits(accountId: Id): Pick<FileNodeCapability, 'maxSizeFileNodeName' | 'forbiddenNameChars'>
  /** Sends one file; default: `client.upload` with progress. */
  send?(
    client: JmapClient,
    file: File,
    o: { signal: AbortSignal; onProgress(sent: number, total: number): void },
  ): Promise<UploadResponse>
}

export interface UploadOptions {
  /** Uploads at once per account (the server allows `maxConcurrentUpload` per user). Default 4. */
  readonly concurrency?: number
  /** Items finished within this time share one commit. Default 50. */
  readonly batchMs?: number
  /** A finished item leaves the list after this. Default 10 000. */
  readonly doneMs?: number
  /** First wait after "too many uploads"; doubles each time. Default 1000. */
  readonly backoffMs?: number
}

const MAX_BUSY_RETRIES = 5
const MAX_RESUME_ATTEMPTS = 3
const LIMIT_PROBLEM = 'urn:ietf:params:jmap:error:limit'

/**
 * What of `files` fits in `remaining` octets, in order: each file that still fits, so a big one does not stop the
 * small ones behind it. An advisory check; the server decides.
 */
export function fitting(files: readonly File[], remaining: number): { fits: File[]; left: File[] } {
  const fits: File[] = []
  const left: File[] = []
  let room = remaining
  for (const f of files) {
    if (f.size <= room) {
      room -= f.size
      fits.push(f)
    } else left.push(f)
  }
  return { fits, left }
}

/**
 * Browser uploads (RFC 8620 §6.1): one POST per file, then one `FileNode/set` for the files that arrived together.
 * It lives apart from the Files view so uploads continue when the user goes to Mail. A file is re-sent whole after
 * a failure: JMAP has no resume.
 */
export class UploadQueue {
  readonly store = new Store<{ readonly items: readonly UploadItem[] }>({ items: [] })
  readonly #deps: UploaderDeps
  readonly #opts: Required<UploadOptions>
  readonly #aborts = new Map<number, AbortController>()
  readonly #timers = new Set<ReturnType<typeof setTimeout>>()
  readonly #pendingCommit = new Map<Id, number[]>()
  #batchTimer: ReturnType<typeof setTimeout> | undefined
  #seq = 0

  constructor(deps: UploaderDeps, opts: UploadOptions = {}) {
    this.#deps = deps
    this.#opts = { concurrency: 4, batchMs: 50, doneMs: 10_000, backoffMs: 1000, ...opts }
  }

  get items(): readonly UploadItem[] {
    return this.store.get().items
  }

  /** Something is on its way: the page should not be left. */
  get active(): boolean {
    return this.items.some((i) => i.state === 'uploading' || i.state === 'committing')
  }

  /** Adds files to upload into `target`; names and sizes that can never work are refused at once, without a request. */
  add(files: readonly File[], target: UploadTarget): readonly number[] {
    const client = this.#deps.clientFor(target.accountId)
    const max = client.core.maxSizeUpload
    const ids: number[] = []
    const items: UploadItem[] = []
    for (const file of files) {
      const id = ++this.#seq
      const checked = validateName(file.name, this.#deps.nameLimits(target.accountId))
      const base: UploadItem = {
        id,
        accountId: target.accountId,
        parentId: target.parentId,
        file,
        name: checked.ok ? checked.name : file.name,
        size: file.size,
        state: 'queued',
        progress: 0,
        attempts: 0,
        mode: null,
      }
      if (!checked.ok)
        items.push({
          ...base,
          state: 'refused',
          error: uploadText.t('error.refused', { name: truncate(safeText(file.name), 60), reason: checked.reason }),
        })
      else if (file.size > max) items.push({ ...base, state: 'refused', error: tooBig(file.name, file.size, max) })
      else items.push(base)
      ids.push(id)
    }
    this.store.set((s) => ({ items: [...s.items, ...items] }))
    this.#pump()
    return ids
  }

  #patch(id: number, patch: Partial<UploadItem>): void {
    this.store.set((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) }))
  }

  #item(id: number): UploadItem | undefined {
    return this.items.find((i) => i.id === id)
  }

  #pump(): void {
    const running = new Map<Id, number>()
    for (const i of this.items)
      if (i.state === 'uploading') running.set(i.accountId, (running.get(i.accountId) ?? 0) + 1)
    for (const i of this.items) {
      if (i.state !== 'queued' || this.#waiting.has(i.id)) continue
      const limit = Math.min(this.#opts.concurrency, this.#deps.clientFor(i.accountId).core.maxConcurrentUpload)
      const n = running.get(i.accountId) ?? 0
      if (n >= limit) continue
      running.set(i.accountId, n + 1)
      void this.#upload(i.id)
    }
  }

  /** Items waiting out a "too many uploads" refusal. */
  readonly #waiting = new Set<number>()

  async #upload(id: number): Promise<void> {
    const item = this.#item(id)
    if (item === undefined) return
    const ac = new AbortController()
    this.#aborts.set(id, ac)
    this.#patch(id, { state: 'uploading', progress: 0, error: undefined, cause: undefined })
    const client = this.#deps.clientFor(item.accountId)
    const send =
      this.#deps.send ??
      ((c: JmapClient, file: File, o: { signal: AbortSignal; onProgress(sent: number, total: number): void }) =>
        c.upload(file, o.signal, o.onProgress))
    try {
      const up = await send(client, item.file, {
        signal: ac.signal,
        onProgress: (sent, total) => this.#patch(id, { progress: total === 0 ? 0 : sent / total }),
      })
      this.#aborts.delete(id)
      this.#patch(id, { blobId: up.blobId, progress: 1 })
      this.#commitSoon(id)
    } catch (err) {
      this.#aborts.delete(id)
      this.#failed(id, err, ac.signal.aborted)
    }
    this.#pump()
  }

  #failed(id: number, err: unknown, aborted: boolean): void {
    const item = this.#item(id)
    if (item === undefined || aborted || item.state === 'canceled') return
    const attempts = item.attempts + 1
    if (err instanceof JmapError && err.type === LIMIT_PROBLEM && err.limit === 'maxConcurrentUpload') {
      if (attempts > MAX_BUSY_RETRIES) {
        this.#patch(id, { state: 'error', attempts, error: uploadText.t('error.busy') })
        return
      }
      this.#patch(id, { state: 'queued', attempts, progress: 0 })
      this.#waiting.add(id)
      this.#later(
        () => {
          this.#waiting.delete(id)
          this.#pump()
        },
        this.#opts.backoffMs * 2 ** (attempts - 1),
      )
      return
    }
    if (err instanceof JmapError && err.status === 413) {
      this.#patch(id, {
        state: 'refused',
        attempts,
        error: tooBig(item.file.name, item.size, this.#deps.clientFor(item.accountId).core.maxSizeUpload),
      })
      return
    }
    this.#patch(id, {
      state: 'error',
      attempts,
      error: errorText(err),
      ...(err instanceof JmapError && err.type === 'network' ? { cause: 'network' as const } : {}),
    })
  }

  #later(run: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.#timers.delete(t)
      run()
    }, ms)
    this.#timers.add(t)
  }

  #commitSoon(id: number): void {
    const item = this.#item(id) as UploadItem
    this.#patch(id, { state: 'committing' })
    this.#pendingCommit.set(item.accountId, [...(this.#pendingCommit.get(item.accountId) ?? []), id])
    if (this.#batchTimer !== undefined) return
    this.#batchTimer = setTimeout(() => {
      this.#batchTimer = undefined
      this.#flush()
    }, this.#opts.batchMs)
  }

  #flush(): void {
    for (const [accountId, ids] of this.#pendingCommit) {
      this.#pendingCommit.delete(accountId)
      void this.#commit(accountId, ids)
    }
  }

  async #commit(accountId: Id, ids: readonly number[]): Promise<void> {
    const items = ids.flatMap((id) => this.#item(id) ?? [])
    const entries: CommitEntry[] = items.map((i) => ({
      parentId: i.parentId,
      name: i.name,
      blobId: i.blobId as Id,
      mediaType: i.file.type || 'application/octet-stream',
      modified: i.file.lastModified > 0 ? new Date(i.file.lastModified).toISOString().replace(/\.\d+Z$/, 'Z') : null,
      mode: i.mode,
      ...(i.existingId === undefined ? {} : { existingId: i.existingId }),
    }))
    let results: CommitResult[]
    try {
      results = await this.#deps.commit(accountId, entries)
    } catch (err) {
      for (const i of items)
        this.#patch(i.id, {
          state: 'error',
          error: errorText(err),
          ...(err instanceof JmapError && err.type === 'network' ? { cause: 'network' as const } : {}),
        })
      return
    }
    items.forEach((i, n) => {
      const r = results[n] as CommitResult
      if (r.ok) this.#done(i.id)
      else this.#commitFailed(i, r.error)
    })
    this.#pump()
  }

  #done(id: number): void {
    this.#patch(id, { state: 'done', progress: 1 })
    this.#later(() => this.dismiss(id), this.#opts.doneMs)
  }

  #commitFailed(i: UploadItem, error: SetError): void {
    if (error.type === 'alreadyExists' && error.existingId !== undefined)
      this.#patch(i.id, { state: 'conflict', existingId: error.existingId, mode: null })
    // the blob expired (24 hours): send the bytes again, once
    else if (error.type === 'blobNotFound' && i.attempts === 0)
      this.#patch(i.id, { state: 'queued', blobId: undefined, progress: 0, attempts: 1 })
    else this.#patch(i.id, { state: 'error', error: fileErrorText(error, { name: i.name }) })
  }

  /** The first item waiting for the user's word about its name. */
  get conflict(): UploadItem | undefined {
    return this.items.find((i) => i.state === 'conflict')
  }

  /** Settles the first name clash; with `all` the same way for every other clash now and in this batch. */
  resolveConflict(choice: 'rename' | 'replace' | 'skip', all = false): void {
    const first = this.conflict
    if (first === undefined) return
    const targets = all ? this.items.filter((i) => i.state === 'conflict') : [first]
    for (const i of targets) {
      if (choice === 'skip') this.#patch(i.id, { state: 'canceled', error: uploadText.t('error.skipped') })
      else {
        this.#patch(i.id, { mode: choice })
        this.#commitSoon(i.id)
      }
    }
  }

  cancel(id: number): void {
    const item = this.#item(id)
    if (item === undefined || item.state === 'done' || item.state === 'canceled') return
    this.#aborts.get(id)?.abort()
    this.#aborts.delete(id)
    this.#waiting.delete(id)
    this.#patch(id, { state: 'canceled', error: undefined })
    this.#pump()
  }

  /** Tries an item again: only the commit when its bytes are there. */
  retry(id: number): void {
    const item = this.#item(id)
    if (item === undefined || (item.state !== 'error' && item.state !== 'canceled')) return
    this.#patch(id, { attempts: 0, error: undefined, cause: undefined, progress: item.blobId === undefined ? 0 : 1 })
    if (item.blobId !== undefined) this.#commitSoon(id)
    else {
      this.#patch(id, { state: 'queued' })
      this.#pump()
    }
  }

  retryAll(): void {
    for (const i of this.items) if (i.state === 'error') this.retry(i.id)
  }

  /** After a reconnect: items that failed for lack of a network try again, up to three times. */
  resume(): void {
    for (const i of this.items) {
      if (i.state !== 'error' || i.cause !== 'network' || i.attempts >= MAX_RESUME_ATTEMPTS) continue
      this.#patch(i.id, { error: undefined, cause: undefined })
      if (i.blobId !== undefined) this.#commitSoon(i.id)
      else {
        this.#patch(i.id, { state: 'queued' })
        this.#pump()
      }
    }
  }

  dismiss(id: number): void {
    this.store.set((s) => ({ items: s.items.filter((i) => i.id !== id) }))
  }

  /** Removes every finished, refused, skipped and canceled item. */
  clearFinished(): void {
    this.store.set((s) => ({
      items: s.items.filter((i) => i.state !== 'done' && i.state !== 'refused' && i.state !== 'canceled'),
    }))
  }

  /** Stops timers and uploads (sign-out). */
  close(): void {
    for (const ac of this.#aborts.values()) ac.abort()
    for (const t of this.#timers) clearTimeout(t)
    clearTimeout(this.#batchTimer)
  }
}

/** One line for the whole list: what needs an answer, how far along it is, what failed, or what arrived. */
export function uploadSummary(items: readonly UploadItem[]): string {
  const running = items.some((i) => i.state === 'uploading' || i.state === 'committing' || i.state === 'queued')
  const done = items.filter((i) => i.state === 'done').length
  const failed = items.filter((i) => i.state === 'error' || i.state === 'refused').length
  const waiting = items.filter((i) => i.state === 'conflict').length
  if (waiting > 0) return uploadText.t('summary.waiting', { count: waiting })
  if (running) {
    const share = items.reduce((n, i) => n + (i.state === 'done' ? 1 : i.progress), 0) / items.length
    return uploadText.t('summary.progress', {
      current: Math.min(done + 1, items.length),
      total: items.length,
      percent: formatPercent(currentLocale(), share),
    })
  }
  if (failed > 0) return uploadText.t('summary.failed', { count: failed })
  return uploadText.t('summary.done', { count: done })
}

function tooBig(name: string, size: number, max: number): string {
  return uploadText.t('error.tooBig', {
    name: truncate(safeText(name), 60),
    size: formatSize(size),
    max: formatSize(max),
  })
}
