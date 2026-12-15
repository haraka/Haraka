import { randomBytes } from 'node:crypto'
import { type AccountId, type Cancellable, createServiceRef } from 'haraka/core'
import { type AccountStore, StoreError, type StoreService } from '#store'

/** Account metadata (RFC 5464 server entries) under this prefix hold the scripts and the delivery-side state. */
export const SIEVE_METADATA_ROOT = '/private/vendor/haraka/sieve'

/** Marks a `ScriptStore` backed by account metadata (`setMetadata`), so `createSieveRunner` can cache via beacons. */
export const METADATA_SCRIPT_STORE = Symbol('haraka.sieve.metadataScriptStore')

export interface MetadataScriptStore extends ScriptStore {
  readonly [METADATA_SCRIPT_STORE]: true
  /** The active script and the `state` it was read at, in one read. */
  activeAndState(
    account: AccountId,
    signal?: Cancellable,
  ): Promise<{ readonly active: StoredScript | null; readonly state: string }>
}

export interface StoredScript {
  /** Server-set, immutable; the JMAP SieveScript id. */
  readonly id: string
  /** Unique per account; ManageSieve names (RFC 5804 §1.6). */
  readonly name: string
  readonly source: string
  readonly active: boolean
}

export interface ScriptLimits {
  /** UTF-8 bytes of one script. */
  readonly maxScriptBytes: number
  readonly maxScripts: number
  /** Octets of a name (RFC 9661 asks for at least 512). */
  readonly maxNameBytes: number
}

export const DEFAULT_SCRIPT_LIMITS: ScriptLimits = { maxScriptBytes: 256 * 1024, maxScripts: 64, maxNameBytes: 512 }

export type ScriptErrorCode =
  | 'NONEXISTENT'
  | 'ALREADYEXISTS'
  | 'ACTIVE'
  | 'QUOTA/MAXSCRIPTS'
  | 'QUOTA/MAXSIZE'
  | 'BADNAME'

/** Codes are the RFC 5804 §1.3 response codes, so ManageSieve can send them as they are. */
export class ScriptError extends Error {
  readonly code: ScriptErrorCode
  constructor(code: ScriptErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/** Per-account Sieve scripts, shared by ManageSieve, JMAP Sieve and the delivery runner. */
export interface ScriptStore {
  readonly limits: ScriptLimits
  list(account: AccountId, signal?: Cancellable): Promise<readonly StoredScript[]>
  /** By name. */
  get(account: AccountId, name: string, signal?: Cancellable): Promise<StoredScript | null>
  getById(account: AccountId, id: string, signal?: Cancellable): Promise<StoredScript | null>
  active(account: AccountId, signal?: Cancellable): Promise<StoredScript | null>
  /** Creates or replaces by name; returns the stored script. */
  put(account: AccountId, name: string, source: string, signal?: Cancellable): Promise<StoredScript>
  /** Changes a script found by id: a new name and/or new source. */
  update(
    account: AccountId,
    id: string,
    change: { readonly name?: string; readonly source?: string },
    signal?: Cancellable,
  ): Promise<StoredScript>
  rename(account: AccountId, from: string, to: string, signal?: Cancellable): Promise<void>
  /** By id; the active script cannot be deleted (`ACTIVE`). */
  delete(account: AccountId, id: string, signal?: Cancellable): Promise<void>
  /** Activates the script with this id; null deactivates all. */
  activate(account: AccountId, id: string | null, signal?: Cancellable): Promise<void>
  /** Bumps on every change; JMAP's SieveScript state. */
  state(account: AccountId, signal?: Cancellable): Promise<string>
  /** Whether a new or replacing script of this size fits (`HAVESPACE`); throws the quota error. */
  checkSpace(account: AccountId, name: string, bytes: number, signal?: Cancellable): Promise<void>
}

/** The account script store, shared by ManageSieve, JMAP Sieve and delivery; whoever starts first provides it. */
export const sieveScriptStoreRef = createServiceRef<ScriptStore>('sieve.scripts')

/** RFC 5804 §1.6 names: non-empty, no controls, no U+2028/9; "/" is refused for RFC 6609 global names. */
export function checkName(name: string, limits: ScriptLimits): void {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: RFC 5804 forbids exactly these
  if (!name || /[\u0000-\u001f\u007f-\u009f\u2028\u2029/]/.test(name) || !name.isWellFormed())
    throw new ScriptError('BADNAME', 'invalid script name')
  if (Buffer.byteLength(name) > limits.maxNameBytes) throw new ScriptError('BADNAME', 'script name too long')
}

interface Record_ {
  readonly id: string
  readonly name: string
  readonly source: string
}

const enc = new TextEncoder()
const dec = new TextDecoder()
const STATE = `${SIEVE_METADATA_ROOT}/state`

/**
 * Scripts as account metadata: one entry per script (`…/script/<id>`, JSON) and `…/active` holding the active id.
 * Writes for one account are serialised in this process.
 */
export function metadataScriptStore(store: StoreService, limits: Partial<ScriptLimits> = {}): MetadataScriptStore {
  const lim = { ...DEFAULT_SCRIPT_LIMITS, ...limits }
  const queues = new Map<AccountId, Promise<unknown>>()

  async function open(account: AccountId, signal?: Cancellable): Promise<AccountStore> {
    try {
      return await store.open(account, signal)
    } catch (err) {
      if (!(err instanceof StoreError && err.code === 'STORE_NO_MAILBOX')) throw err
      await store.ensureAccount(account, signal)
      return store.open(account, signal)
    }
  }

  async function withAccount<T>(
    account: AccountId,
    signal: Cancellable | undefined,
    fn: (s: AccountStore) => Promise<T>,
  ) {
    const s = await open(account, signal)
    try {
      return await fn(s)
    } finally {
      await s.close()
    }
  }

  /** Read-modify-write, one at a time per account. */
  function serial<T>(account: AccountId, fn: () => Promise<T>): Promise<T> {
    const prev = queues.get(account) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const settled = next.catch(() => undefined)
    queues.set(account, settled)
    void settled.then(() => {
      if (queues.get(account) === settled) queues.delete(account)
    })
    return next
  }

  async function load(s: AccountStore, signal?: Cancellable) {
    const entries = await s.getMetadata(null, [SIEVE_METADATA_ROOT], { depth: 'infinity' }, signal)
    const scripts: Record_[] = []
    let active: string | null = null
    let state = 0
    for (const e of entries) {
      if (e.value === null) continue
      const rel = e.name.slice(SIEVE_METADATA_ROOT.length + 1)
      if (rel.startsWith('script/')) scripts.push(JSON.parse(dec.decode(e.value)) as Record_)
      else if (rel === 'active') active = dec.decode(e.value) || null
      else if (rel === 'state') state = Number(dec.decode(e.value))
    }
    const list = scripts
      .map((r) => ({ id: r.id, name: r.name, source: r.source, active: r.id === active }))
      .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return { list, state }
  }

  const scriptEntry = (r: Record_) => ({
    name: `${SIEVE_METADATA_ROOT}/script/${r.id}`,
    value: enc.encode(JSON.stringify({ id: r.id, name: r.name, source: r.source })),
  })
  const stateEntry = (state: number) => ({ name: STATE, value: enc.encode(String(state + 1)) })

  function checkSize(source: string) {
    if (Buffer.byteLength(source) > lim.maxScriptBytes)
      throw new ScriptError('QUOTA/MAXSIZE', `script is larger than ${lim.maxScriptBytes} bytes`)
  }

  const read = <T>(account: AccountId, signal: Cancellable | undefined, fn: (l: StoredScript[]) => T) =>
    withAccount(account, signal, async (s) => fn((await load(s, signal)).list))

  const scriptStore: MetadataScriptStore = {
    [METADATA_SCRIPT_STORE]: true,
    limits: lim,
    list: (account, signal) => read(account, signal, (l) => l),
    get: (account, name, signal) => read(account, signal, (l) => l.find((x) => x.name === name) ?? null),
    getById: (account, id, signal) => read(account, signal, (l) => l.find((x) => x.id === id) ?? null),
    active: (account, signal) => read(account, signal, (l) => l.find((x) => x.active) ?? null),
    state: (account, signal) =>
      withAccount(account, signal, async (s) => {
        const [e] = await s.getMetadata(null, [STATE], { depth: 0 }, signal)
        return String(e?.value ? Number(dec.decode(e.value)) : 0)
      }),
    activeAndState: (account, signal) =>
      withAccount(account, signal, async (s) => {
        const { list, state } = await load(s, signal)
        return { active: list.find((x) => x.active) ?? null, state: String(state) }
      }),

    async checkSpace(account, name, bytes, signal) {
      if (bytes > lim.maxScriptBytes)
        throw new ScriptError('QUOTA/MAXSIZE', `script is larger than ${lim.maxScriptBytes} bytes`)
      const list = await this.list(account, signal)
      if (!list.some((x) => x.name === name) && list.length >= lim.maxScripts)
        throw new ScriptError('QUOTA/MAXSCRIPTS', `at most ${lim.maxScripts} scripts`)
    },

    async put(account, name, source, signal) {
      checkName(name, lim)
      checkSize(source)
      return serial(account, () =>
        withAccount(account, signal, async (s) => {
          const { list, state } = await load(s, signal)
          const existing = list.find((x) => x.name === name)
          if (!existing && list.length >= lim.maxScripts)
            throw new ScriptError('QUOTA/MAXSCRIPTS', `at most ${lim.maxScripts} scripts`)
          const r = { id: existing?.id ?? `S${randomBytes(9).toString('base64url')}`, name, source }
          await s.setMetadata(null, [scriptEntry(r), stateEntry(state)], signal)
          return { ...r, active: existing?.active ?? false }
        }),
      )
    },

    async update(account, id, change, signal) {
      if (change.name !== undefined) checkName(change.name, lim)
      if (change.source !== undefined) checkSize(change.source)
      return serial(account, () =>
        withAccount(account, signal, async (s) => {
          const { list, state } = await load(s, signal)
          const current = list.find((x) => x.id === id)
          if (!current) throw new ScriptError('NONEXISTENT', 'no such script')
          const name = change.name ?? current.name
          if (list.some((x) => x.name === name && x.id !== id))
            throw new ScriptError('ALREADYEXISTS', 'a script with that name exists')
          const r = { id, name, source: change.source ?? current.source }
          await s.setMetadata(null, [scriptEntry(r), stateEntry(state)], signal)
          return { ...r, active: current.active }
        }),
      )
    },

    async rename(account, from, to, signal) {
      checkName(to, lim)
      const current = await this.get(account, from, signal)
      if (!current) throw new ScriptError('NONEXISTENT', 'no such script')
      await this.update(account, current.id, { name: to }, signal)
    },

    delete(account, id, signal) {
      return serial(account, () =>
        withAccount(account, signal, async (s) => {
          const { list, state } = await load(s, signal)
          const current = list.find((x) => x.id === id)
          if (!current) throw new ScriptError('NONEXISTENT', 'no such script')
          if (current.active) throw new ScriptError('ACTIVE', 'the active script cannot be deleted')
          await s.setMetadata(
            null,
            [{ name: `${SIEVE_METADATA_ROOT}/script/${id}`, value: null }, stateEntry(state)],
            signal,
          )
        }),
      )
    },

    activate(account, id, signal) {
      return serial(account, () =>
        withAccount(account, signal, async (s) => {
          const { list, state } = await load(s, signal)
          if (id !== null && !list.some((x) => x.id === id)) throw new ScriptError('NONEXISTENT', 'no such script')
          const current = list.find((x) => x.active)?.id ?? null
          if (current === id) return
          await s.setMetadata(
            null,
            [{ name: `${SIEVE_METADATA_ROOT}/active`, value: id === null ? null : enc.encode(id) }, stateEntry(state)],
            signal,
          )
        }),
      )
    },
  }
  return scriptStore
}
