import { createHash } from 'node:crypto'
import type { AccountId, PrincipalId } from 'haraka/core'
import { foldName, type FileNodeId } from '#files'

export const SCRATCH_ENTRY_BYTES = 1024 ** 2
export const SCRATCH_ACCOUNT_BYTES = 4 * 1024 ** 2
export const SCRATCH_ACCOUNT_ENTRIES = 256
export const SCRATCH_TOTAL_BYTES = 64 * 1024 ** 2
export const SCRATCH_TOTAL_ENTRIES = 4096
export const SCRATCH_IDLE_MS = 3_600_000

/** Whose memory an entry is charged to (`account`) and where it appears: the folder `parent` of `space`, as seen by `actor`. */
export interface ScratchScope {
  readonly account: AccountId
  readonly actor: PrincipalId
  readonly space: AccountId
  readonly parent: FileNodeId
}

export interface ScratchLock {
  readonly token: string
  readonly principal: PrincipalId
  readonly owner: string | null
  readonly infinite: boolean
  /** ms. */
  readonly expiresAt: number
}

export interface ScratchEntry {
  readonly scope: ScratchScope
  /** The names below the real folder, as written; the first is the scratch name. */
  readonly path: readonly string[]
  readonly directory: boolean
  readonly bytes: Uint8Array
  readonly mediaType: string | null
  /** Hex SHA-256 of the bytes, like a file's blob id. */
  readonly etag: string
  readonly created: number
  readonly modified: number
  readonly lock: ScratchLock | null
}

export interface ScratchContent {
  readonly directory: boolean
  readonly bytes?: Uint8Array
  readonly mediaType?: string | null
  readonly modified?: number
}

interface Slot {
  entry: ScratchEntry
  used: number
}

interface Usage {
  entries: number
  bytes: number
}

const SEP = '\0'
const EMPTY = new Uint8Array(0)

const prefixOf = (scope: ScratchScope): string => `${scope.actor}${SEP}${scope.space}${SEP}${scope.parent}${SEP}`
const keyOf = (scope: ScratchScope, path: readonly string[]): string => prefixOf(scope) + path.map(foldName).join(SEP)

/**
 * The in-memory area that holds what WebDAV clients write under scratch names (`isScratchName`). Per process; bounded
 * per entry, per account and overall; the least recently used entries go first, and an entry unused for an hour expires.
 * Names cannot contain NUL, so a key cannot be forged from another scope's names.
 */
export interface ScratchArea {
  readonly entries: number
  readonly bytes: number
  /** Counts as a use. */
  find(scope: ScratchScope, path: readonly string[], now: number): ScratchEntry | null
  /** The direct children of `path` (`[]`: of the real folder). Not a use. */
  children(scope: ScratchScope, path: readonly string[], now: number): ScratchEntry[]
  /** `content.bytes` must not exceed `SCRATCH_ENTRY_BYTES`. A replaced entry keeps its lock. Null when the entry is evicted at once. */
  put(scope: ScratchScope, path: readonly string[], content: ScratchContent, now: number): ScratchEntry | null
  /** The entry must exist. */
  lock(scope: ScratchScope, path: readonly string[], lock: ScratchLock | null, now: number): void
  /** The entry and everything below it. */
  remove(scope: ScratchScope, path: readonly string[], now: number): boolean
  /** The target and its subtree are replaced; the source must exist. */
  move(
    from: { readonly scope: ScratchScope; readonly path: readonly string[] },
    to: { readonly scope: ScratchScope; readonly path: readonly string[] },
    now: number,
    how: { readonly copy: boolean; readonly recursive: boolean },
  ): void
}

export function createScratchArea(): ScratchArea {
  // Map order is use order: a use deletes and re-sets, so the first key is the least recently used.
  const slots = new Map<string, Slot>()
  const accounts = new Map<AccountId, Usage>()
  const total: Usage = { entries: 0, bytes: 0 }

  const usage = (account: AccountId): Usage => {
    const known = accounts.get(account)
    if (known !== undefined) return known
    const fresh = { entries: 0, bytes: 0 }
    accounts.set(account, fresh)
    return fresh
  }

  function drop(key: string): void {
    const slot = slots.get(key) as Slot
    slots.delete(key)
    const u = usage(slot.entry.scope.account)
    for (const t of [u, total]) {
      t.entries -= 1
      t.bytes -= slot.entry.bytes.length
    }
    if (u.entries === 0) accounts.delete(slot.entry.scope.account)
  }

  function store(key: string, entry: ScratchEntry, now: number): void {
    if (slots.has(key)) drop(key)
    slots.set(key, { entry, used: now })
    const u = usage(entry.scope.account)
    for (const t of [u, total]) {
      t.entries += 1
      t.bytes += entry.bytes.length
    }
  }

  function evictOldest(over: (u: Usage) => boolean, account: AccountId | null): void {
    const u = account === null ? total : usage(account)
    for (const [key, slot] of slots) {
      if (!over(u)) return
      if (account === null || slot.entry.scope.account === account) drop(key)
    }
  }

  function trim(account: AccountId): void {
    evictOldest((u) => u.entries > SCRATCH_ACCOUNT_ENTRIES || u.bytes > SCRATCH_ACCOUNT_BYTES, account)
    evictOldest((u) => u.entries > SCRATCH_TOTAL_ENTRIES || u.bytes > SCRATCH_TOTAL_BYTES, null)
  }

  function expire(now: number): void {
    for (const [key, slot] of slots) {
      if (now - slot.used < SCRATCH_IDLE_MS) return
      drop(key)
    }
  }

  const live = (entry: ScratchEntry, now: number): ScratchEntry =>
    entry.lock !== null && entry.lock.expiresAt <= now ? { ...entry, lock: null } : entry

  function subtree(scope: ScratchScope, path: readonly string[]): string[] {
    const own = keyOf(scope, path)
    return [...slots.keys()].filter((k) => k === own || k.startsWith(own + SEP))
  }

  const area: ScratchArea = {
    get entries() {
      return total.entries
    },
    get bytes() {
      return total.bytes
    },
    find(scope, path, now) {
      expire(now)
      const key = keyOf(scope, path)
      const slot = slots.get(key)
      if (slot === undefined) return null
      slot.entry = live(slot.entry, now)
      slots.delete(key)
      slot.used = now
      slots.set(key, slot)
      return slot.entry
    },
    children(scope, path, now) {
      expire(now)
      const prefix = path.length === 0 ? prefixOf(scope) : keyOf(scope, path) + SEP
      const out: ScratchEntry[] = []
      for (const [key, slot] of slots)
        if (key.startsWith(prefix) && slot.entry.path.length === path.length + 1) out.push(live(slot.entry, now))
      return out
    },
    put(scope, path, content, now) {
      expire(now)
      const key = keyOf(scope, path)
      const bytes = content.bytes ?? EMPTY
      const before = slots.get(key)?.entry
      const entry: ScratchEntry = {
        scope,
        path,
        directory: content.directory,
        bytes,
        mediaType: content.mediaType ?? null,
        etag: content.directory ? '' : createHash('sha256').update(bytes).digest('hex'),
        created: before?.created ?? now,
        modified: content.modified ?? now,
        lock: before === undefined ? null : live(before, now).lock,
      }
      store(key, entry, now)
      trim(scope.account)
      return slots.has(key) ? entry : null
    },
    lock(scope, path, lock, now) {
      const key = keyOf(scope, path)
      const slot = slots.get(key) as Slot
      slot.entry = { ...slot.entry, lock }
      slots.delete(key)
      slot.used = now
      slots.set(key, slot)
    },
    remove(scope, path, now) {
      expire(now)
      const keys = subtree(scope, path)
      for (const k of keys) drop(k)
      return keys.length > 0
    },
    move(from, to, now, how) {
      expire(now)
      const sources = subtree(from.scope, from.path)
        .filter((k) => how.recursive || k === keyOf(from.scope, from.path))
        .map((k) => (slots.get(k) as Slot).entry)
      for (const k of subtree(to.scope, to.path)) drop(k)
      if (!how.copy) for (const e of sources) drop(keyOf(e.scope, e.path))
      for (const e of sources) {
        const path = [...to.path, ...e.path.slice(from.path.length)]
        store(keyOf(to.scope, path), { ...e, scope: to.scope, path, lock: how.copy ? null : e.lock }, now)
      }
      trim(to.scope.account)
    },
  }
  return area
}
