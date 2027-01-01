import type { AccountId, Cancellable } from 'haraka/core'
import { compile, EXTENSIONS } from '@haraka/sieve'
import { DEFAULT_RUN_LIMITS } from '@haraka/sieve'
import type { ScriptRefusal } from './snoozed.ts'
import { ScriptError, type ScriptStore, type StoredScript } from './storage.ts'

/** RFC 9661 §1.2.1. */
export const JMAP_SIEVE_CAPABILITY = 'urn:ietf:params:jmap:sieve'

/** What these handlers read from a JMAP method context (structurally `haraka-suite/jmap`'s `MethodContext`). */
export interface SieveMethodContext {
  readonly principal: { readonly accountId: AccountId }
  readonly signal: Cancellable
  readonly createdIds: Map<string, string>
}

export type SieveMethodHandler = (
  args: Readonly<Record<string, unknown>>,
  ctx: SieveMethodContext,
) => Promise<Record<string, unknown>>

export interface SieveJmapOptions {
  readonly scripts: ScriptStore
  readonly extensions?: Iterable<string>
  readonly maxRedirects?: number
  /** Stores script bytes as a blob this account may download; returns the blob id. */
  upload(ctx: SieveMethodContext, bytes: Uint8Array): Promise<string>
  /** A blob this account may read, or null. */
  download(ctx: SieveMethodContext, blobId: string): Promise<Uint8Array | null>
  /** Refuses a script that compiles but may not be stored (`invalidSieve` with the reason). */
  readonly refuse?: ScriptRefusal
  /** Builds the server's method-level error (`haraka-suite/jmap` `MethodError`), so dispatch reports it as is. */
  methodError(type: string, description?: string): Error
}

const PROPERTIES = ['id', 'name', 'blobId', 'isActive']

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

type SetError = { type: string; description?: string; properties?: string[]; existingId?: string }

/** RFC 9661 §1.2.1: the session's and each account's capability objects. */
export function sieveCapabilities(opts: Pick<SieveJmapOptions, 'scripts' | 'extensions' | 'maxRedirects'>) {
  const extensions = [...(opts.extensions ?? EXTENSIONS)]
  return {
    session: { implementation: 'Haraka 4 Sieve' },
    account: {
      maxSizeScriptName: opts.scripts.limits.maxNameBytes,
      maxSizeScript: opts.scripts.limits.maxScriptBytes,
      maxNumberScripts: opts.scripts.limits.maxScripts,
      maxNumberRedirects: opts.maxRedirects ?? DEFAULT_RUN_LIMITS.maxRedirects,
      sieveExtensions: extensions,
      notificationMethods: extensions.includes('enotify') ? ['mailto'] : null,
      externalLists: null,
    },
  }
}

/** SieveScript/get, /set, /query and /validate (RFC 9661 §2), to mount in the JMAP server under the capability. */
export function sieveMethods(opts: SieveJmapOptions): [string, { capability: string; handler: SieveMethodHandler }][] {
  const extensions = opts.extensions ? [...opts.extensions] : undefined
  const fail = (type: string, description?: string): never => {
    throw opts.methodError(type, description)
  }

  function account(args: Readonly<Record<string, unknown>>, ctx: SieveMethodContext): AccountId {
    if (typeof args.accountId !== 'string') fail('invalidArguments', 'accountId is required')
    if (args.accountId !== ctx.principal.accountId) fail('accountNotFound')
    return ctx.principal.accountId
  }

  /** The script text of a blob, or the SetError that refuses it. */
  async function source(ctx: SieveMethodContext, blobId: unknown): Promise<string | SetError> {
    if (typeof blobId !== 'string') return { type: 'invalidProperties', properties: ['blobId'] }
    const bytes = await opts.download(ctx, blobId)
    if (!bytes) return { type: 'blobNotFound', description: `no blob ${blobId}` }
    if (bytes.length > opts.scripts.limits.maxScriptBytes) return { type: 'tooLarge' }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return { type: 'invalidSieve', description: 'the script is not UTF-8' }
    }
    if (!text) return { type: 'invalidSieve', description: 'the script is empty' }
    const c = compile(text, extensions ? { extensions } : {})
    if (!c.ok) return { type: 'invalidSieve', description: c.error.message }
    const refused = await opts.refuse?.(ctx.principal.accountId, c.script, ctx.signal)
    if (refused) return { type: 'invalidSieve', description: refused }
    return text
  }

  const scriptError = (err: unknown): SetError => {
    if (!(err instanceof ScriptError)) throw err
    switch (err.code) {
      case 'QUOTA/MAXSIZE':
        return { type: 'tooLarge', description: err.message }
      case 'QUOTA/MAXSCRIPTS':
        return { type: 'overQuota', description: err.message }
      case 'BADNAME':
        return { type: 'invalidProperties', properties: ['name'], description: err.message }
      case 'NONEXISTENT':
        return { type: 'notFound' }
      case 'ACTIVE':
        return { type: 'sieveIsActive' }
      default:
        return { type: 'alreadyExists', description: err.message }
    }
  }

  async function get(args: Readonly<Record<string, unknown>>, ctx: SieveMethodContext) {
    const id = account(args, ctx)
    const ids = args.ids
    if (ids !== undefined && ids !== null && !(Array.isArray(ids) && ids.every((i) => typeof i === 'string')))
      fail('invalidArguments', 'ids must be a list of ids or null')
    const properties = args.properties
    if (
      properties !== undefined &&
      properties !== null &&
      !(Array.isArray(properties) && properties.every((p) => PROPERTIES.includes(p)))
    )
      fail('invalidArguments', 'unknown property')
    const want = new Set<string>([...((properties as string[] | null | undefined) ?? PROPERTIES), 'id'])
    const all = await opts.scripts.list(id, ctx.signal)
    const wanted = ids ? (ids as string[]).map((i) => all.find((s) => s.id === i)) : all
    const list: Record<string, unknown>[] = []
    for (const s of wanted) {
      if (!s) continue
      const v: Record<string, unknown> = { id: s.id, name: s.name, isActive: s.active }
      // each blobId is a new upload of the script: only for a get that asks for it
      if (want.has('blobId')) v.blobId = await opts.upload(ctx, new TextEncoder().encode(s.source))
      list.push(Object.fromEntries(Object.entries(v).filter(([k]) => want.has(k))))
    }
    return {
      accountId: id,
      state: await opts.scripts.state(id, ctx.signal),
      list,
      notFound: ids ? (ids as string[]).filter((i) => !all.some((s) => s.id === i)) : [],
    }
  }

  async function set(args: Readonly<Record<string, unknown>>, ctx: SieveMethodContext) {
    const id = account(args, ctx)
    const oldState = await opts.scripts.state(id, ctx.signal)
    if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) fail('stateMismatch')
    const create = args.create ?? {}
    const update = args.update ?? {}
    const destroy = args.destroy ?? []
    if (!isObject(create) || !isObject(update) || !Array.isArray(destroy))
      fail('invalidArguments', 'bad create, update or destroy')
    const created: Record<string, unknown> = {}
    const notCreated: Record<string, SetError> = {}
    const updated: Record<string, unknown> = {}
    const notUpdated: Record<string, SetError> = {}
    const destroyed: string[] = []
    const notDestroyed: Record<string, SetError> = {}
    const resolve = (ref: string) => (ref.startsWith('#') ? (ctx.createdIds.get(ref.slice(1)) ?? ref) : ref)

    for (const [cid, value] of Object.entries(create as Record<string, unknown>)) {
      if (!isObject(value)) {
        notCreated[cid] = { type: 'invalidProperties' }
        continue
      }
      const bad = Object.keys(value).filter(
        (k) => !['name', 'blobId'].includes(k) && !(k === 'isActive' && value[k] === false),
      )
      if (bad.length) {
        notCreated[cid] = { type: 'invalidProperties', properties: bad }
        continue
      }
      const text = await source(ctx, value.blobId)
      if (typeof text !== 'string') {
        notCreated[cid] = text
        continue
      }
      const all = await opts.scripts.list(id, ctx.signal)
      const name = value.name === undefined || value.name === null ? freeName(all) : value.name
      if (typeof name !== 'string') {
        notCreated[cid] = { type: 'invalidProperties', properties: ['name'] }
        continue
      }
      const clash = all.find((s) => s.name === name)
      if (clash) {
        notCreated[cid] = { type: 'alreadyExists', existingId: clash.id }
        continue
      }
      try {
        const s = await opts.scripts.put(id, name, text, ctx.signal)
        ctx.createdIds.set(cid, s.id)
        created[cid] = { id: s.id, name: s.name, blobId: value.blobId, isActive: false }
      } catch (err) {
        notCreated[cid] = scriptError(err)
      }
    }

    for (const [rawId, patch] of Object.entries(update as Record<string, unknown>)) {
      const sid = resolve(rawId)
      if (!isObject(patch)) {
        notUpdated[rawId] = { type: 'invalidPatch' }
        continue
      }
      const current = await opts.scripts.getById(id, sid, ctx.signal)
      if (!current) {
        notUpdated[rawId] = { type: 'notFound' }
        continue
      }
      const bad = Object.keys(patch).filter(
        (k) => !['name', 'blobId'].includes(k) && !(k === 'isActive' && patch[k] === current.active),
      )
      if (bad.length) {
        notUpdated[rawId] = { type: 'invalidProperties', properties: bad }
        continue
      }
      const change: { name?: string; source?: string } = {}
      if (patch.name !== undefined) {
        if (typeof patch.name !== 'string') {
          notUpdated[rawId] = { type: 'invalidProperties', properties: ['name'] }
          continue
        }
        change.name = patch.name
      }
      if (patch.blobId !== undefined) {
        const text = await source(ctx, patch.blobId)
        if (typeof text !== 'string') {
          notUpdated[rawId] = text
          continue
        }
        change.source = text
      }
      try {
        await opts.scripts.update(id, sid, change, ctx.signal)
        updated[rawId] = null
      } catch (err) {
        const e = scriptError(err)
        if (e.type === 'alreadyExists') {
          const clash = (await opts.scripts.list(id, ctx.signal)).find((s) => s.name === change.name)
          if (clash) e.existingId = clash.id
        }
        notUpdated[rawId] = e
      }
    }

    for (const rawId of destroy as unknown[]) {
      if (typeof rawId !== 'string') continue
      try {
        await opts.scripts.delete(id, resolve(rawId), ctx.signal)
        destroyed.push(rawId)
      } catch (err) {
        notDestroyed[rawId] = scriptError(err)
      }
    }

    const failed = Object.keys(notCreated).length + Object.keys(notUpdated).length + Object.keys(notDestroyed).length
    if (!failed) {
      const before = (await opts.scripts.active(id, ctx.signal))?.id ?? null
      let after = before
      if (args.onSuccessDeactivateScript === true) after = null
      if (typeof args.onSuccessActivateScript === 'string') {
        const target = resolve(args.onSuccessActivateScript)
        if (await opts.scripts.getById(id, target, ctx.signal)) after = target
      }
      if (after !== before) {
        await opts.scripts.activate(id, after, ctx.signal)
        const report = (sid: string, isActive: boolean) => {
          const cid = Object.keys(created).find((c) => ctx.createdIds.get(c) === sid)
          if (cid) (created[cid] as Record<string, unknown>).isActive = isActive
          else updated[sid] = { ...(updated[sid] as object | null), isActive }
        }
        if (before) report(before, false)
        if (after) report(after, true)
      }
    }
    const out: Record<string, unknown> = {
      accountId: id,
      oldState,
      newState: await opts.scripts.state(id, ctx.signal),
    }
    const add = (k: string, v: Record<string, unknown> | string[]) => {
      out[k] = (Array.isArray(v) ? v.length : Object.keys(v).length) ? v : null
    }
    add('created', created)
    add('updated', updated)
    add('destroyed', destroyed)
    add('notCreated', notCreated)
    add('notUpdated', notUpdated)
    add('notDestroyed', notDestroyed)
    return out
  }

  async function query(args: Readonly<Record<string, unknown>>, ctx: SieveMethodContext) {
    const id = account(args, ctx)
    const filter = args.filter ?? null
    if (filter !== null && !isObject(filter)) fail('invalidArguments', 'filter must be an object')
    const f = (filter ?? {}) as Record<string, unknown>
    if (Object.keys(f).some((k) => k !== 'name' && k !== 'isActive')) fail('unsupportedFilter')
    let list = [...(await opts.scripts.list(id, ctx.signal))]
    if (typeof f.name === 'string') list = list.filter((s) => s.name.includes(f.name as string))
    if (typeof f.isActive === 'boolean') list = list.filter((s) => s.active === f.isActive)
    const sort = (args.sort ?? []) as { property?: unknown; isAscending?: unknown }[]
    if (!Array.isArray(sort) || sort.some((c) => !isObject(c) || (c.property !== 'name' && c.property !== 'isActive')))
      fail('unsupportedSort')
    list.sort((a, b) => {
      for (const c of sort) {
        const x = c.property === 'name' ? a.name : String(a.active)
        const y = c.property === 'name' ? b.name : String(b.active)
        if (x !== y) return (x < y ? -1 : 1) * (c.isAscending === false ? -1 : 1)
      }
      return 0
    })
    const position = typeof args.position === 'number' && args.position > 0 ? args.position : 0
    const limit = typeof args.limit === 'number' && args.limit >= 0 ? args.limit : list.length
    return {
      accountId: id,
      queryState: await opts.scripts.state(id, ctx.signal),
      canCalculateChanges: false,
      position,
      ids: list.slice(position, position + limit).map((s) => s.id),
      ...(args.calculateTotal === true && { total: list.length }),
    }
  }

  async function validate(args: Readonly<Record<string, unknown>>, ctx: SieveMethodContext) {
    const id = account(args, ctx)
    if (typeof args.blobId !== 'string') fail('invalidArguments', 'blobId is required')
    const text = await source(ctx, args.blobId)
    if (typeof text !== 'string' && text.type === 'blobNotFound') fail('invalidArguments', text.description)
    return { accountId: id, error: typeof text === 'string' ? null : text }
  }

  return [
    ['SieveScript/get', { capability: JMAP_SIEVE_CAPABILITY, handler: get }],
    ['SieveScript/set', { capability: JMAP_SIEVE_CAPABILITY, handler: set }],
    ['SieveScript/query', { capability: JMAP_SIEVE_CAPABILITY, handler: query }],
    ['SieveScript/validate', { capability: JMAP_SIEVE_CAPABILITY, handler: validate }],
  ]
}

function freeName(all: readonly StoredScript[]): string {
  for (let n = 1; ; n++) if (!all.some((s) => s.name === `script-${n}`)) return `script-${n}`
}
