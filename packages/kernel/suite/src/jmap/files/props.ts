import { validateName } from '#files'
import { JMAP_RIGHTS } from 'haraka/core'
import { isObject } from '../args.ts'
import { invalidProperties, SetError } from '../errors.ts'
import { applyPatch, patchedProperties } from '../standard.ts'
import { DEFAULT_MEDIA_TYPE, DIRECTORY_PROPERTIES, FILE_PROPERTIES, FILENODE_PROPERTIES, TRASHED_FROM } from './node.ts'

/** D22 §14.5: the registered roles. Only `trash` exists, and the server manages it. */
const REGISTERED_ROLES = ['root', 'trash', 'home', 'temp', 'documents', 'downloads', 'music', 'pictures', 'videos']

/** RFC 6838 §4.2 `type "/" subtype`, no parameters. */
const MEDIA_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/

export const isMediaType = (v: string): boolean => MEDIA_TYPE.test(v)

const UTC_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

/** RFC 8620 §1.4 UTCDate to ms (whole milliseconds); null when malformed. */
export function parseUtcDate(v: unknown): number | null {
  if (typeof v !== 'string' || !UTC_DATE.test(v)) return null
  const ms = Date.parse(v)
  return Number.isNaN(ms) ? null : ms
}

/** The parent a create or update names: an id (null: top level) or a creation id of an earlier create in the call. */
export type ParentRef = { readonly id: string | null } | { readonly ref: string }

export interface TimeSettings {
  created?: number
  modified?: number
  accessed?: number
}

export interface CreateSpec {
  readonly type: 'File' | 'Directory'
  readonly parent: ParentRef
  readonly name: string
  readonly blobId: string | null
  readonly size: number | null
  readonly mediaType: string | null
  readonly executable: boolean | null
  readonly times: TimeSettings
  readonly isSubscribed: boolean | null
  readonly shareWith: Record<string, Record<string, boolean>> | null
}

export interface Resolution {
  /** Maps a client's `#creationId` of an earlier call (or an id) to the id it names. */
  readonly resolveId: (id: string) => string
  /** Creation ids of this call's own creates. */
  readonly isLocal: (cid: string) => boolean
  readonly now: number
}

const parentOf = (raw: unknown, r: Resolution): ParentRef | null => {
  if (raw === null) return { id: null }
  if (typeof raw !== 'string' || raw === '') return null
  if (raw.startsWith('#')) {
    const cid = raw.slice(1)
    if (r.isLocal(cid)) return { ref: cid }
    const id = r.resolveId(raw)
    return id.startsWith('#') ? null : { id }
  }
  return { id: raw }
}

const TIMES = ['created', 'modified', 'accessed'] as const

function timesOf(source: Readonly<Record<string, unknown>>, now: number, bad: string[]): TimeSettings {
  const out: TimeSettings = {}
  for (const key of TIMES) {
    const v = source[key]
    if (v === undefined) continue
    const ms = v === null ? now : parseUtcDate(v)
    if (ms === null) bad.push(key)
    else out[key] = ms
  }
  return out
}

/**
 * A `shareWith` value as rights objects. D22 §3.1.2: a server that stores two rights as one letter (`mayRename` and
 * `mayDelete` are `x`) rejects a grant that gives them different values.
 */
export function rightsMap(v: unknown): Record<string, Record<string, boolean>> | null {
  if (v === null || v === undefined) return {}
  if (!isObject(v)) return null
  const names = Object.keys(JMAP_RIGHTS.files)
  const out: Record<string, Record<string, boolean>> = {}
  for (const [id, rights] of Object.entries(v)) {
    if (!isObject(rights)) return null
    if (!Object.entries(rights).every(([k, b]) => names.includes(k) && typeof b === 'boolean')) return null
    if ((rights.mayRename ?? false) !== (rights.mayDelete ?? false)) return null
    out[id] = rights as Record<string, boolean>
  }
  return out
}

/** A role a client may not set: a registered one is policy (`forbidden`), another is a bad value. */
function roleError(role: unknown): SetError {
  return typeof role === 'string' && REGISTERED_ROLES.includes(role)
    ? new SetError('forbidden', `the ${role} role is managed by the server`)
    : invalidProperties(['role'])
}

/**
 * Validates a `create` entry (D22 §3.4) without touching the store. Every bad property is named in one
 * invalidProperties; a registered role is `forbidden` once the rest is valid.
 */
export function parseCreate(obj: Readonly<Record<string, unknown>>, r: Resolution): CreateSpec {
  const bad: string[] = []
  const type = obj['@type']
  if (type !== 'File' && type !== 'Directory') throw invalidProperties(['@type'], 'unsupported or missing @type')
  const creatable = new Set([
    '@type',
    'parentId',
    'name',
    'created',
    'modified',
    'accessed',
    ...(type === 'File' ? FILE_PROPERTIES : ['isSubscribed', 'shareWith', 'role']),
  ])
  for (const [key, value] of Object.entries(obj)) {
    if (creatable.has(key)) continue
    // a property of the other type, or a server-set one, with null is ignored (D22 §3.1)
    if (value === null && FILENODE_PROPERTIES.includes(key)) continue
    bad.push(key)
  }
  const parent = Object.hasOwn(obj, 'parentId') ? parentOf(obj.parentId, r) : null
  if (parent === null) bad.push('parentId')
  const name = obj.name
  if (
    typeof name !== 'string' ||
    validateName(name, { topLevel: parent !== null && 'id' in parent && parent.id === null })
  )
    bad.push('name')
  let blobId: string | null = null
  let size: number | null = null
  let mediaType: string | null = null
  let executable: boolean | null = null
  if (type === 'File') {
    if (typeof obj.blobId !== 'string' || obj.blobId === '') bad.push('blobId')
    else blobId = obj.blobId
    if (obj.size !== undefined && obj.size !== null) {
      if (!Number.isSafeInteger(obj.size) || (obj.size as number) < 0) bad.push('size')
      else size = obj.size as number
    }
    if (obj.mediaType !== undefined && obj.mediaType !== null) {
      if (typeof obj.mediaType !== 'string' || !isMediaType(obj.mediaType)) bad.push('mediaType')
      else mediaType = obj.mediaType
    }
    if (obj.executable !== undefined && obj.executable !== null) {
      if (typeof obj.executable !== 'boolean') bad.push('executable')
      else executable = obj.executable
    }
  }
  let isSubscribed: boolean | null = null
  let shareWith: Record<string, Record<string, boolean>> | null = null
  if (type === 'Directory') {
    if (obj.isSubscribed !== undefined && obj.isSubscribed !== null) {
      if (typeof obj.isSubscribed !== 'boolean') bad.push('isSubscribed')
      else isSubscribed = obj.isSubscribed
    }
    if (obj.shareWith !== undefined && obj.shareWith !== null) {
      shareWith = rightsMap(obj.shareWith)
      if (shareWith === null) bad.push('shareWith')
    }
  }
  const times = timesOf(obj, r.now, bad)
  if (bad.length) throw invalidProperties([...new Set(bad)])
  if (type === 'Directory' && obj.role !== undefined && obj.role !== null) throw roleError(obj.role)
  return {
    type,
    parent: parent as ParentRef,
    name: name as string,
    blobId,
    size,
    mediaType,
    executable,
    times,
    isSubscribed,
    shareWith: shareWith && Object.keys(shareWith).length ? shareWith : null,
  }
}

export interface UpdateSpec {
  readonly name?: string
  readonly parent?: ParentRef
  readonly blobId?: string
  readonly mediaType?: string
  readonly executable?: boolean
  readonly times: TimeSettings
  /** `null`: the account's default (true in the user's own account). */
  readonly isSubscribed?: boolean | null
  /** The whole `shareWith` after the patch. */
  readonly shareWith?: Record<string, Record<string, boolean>>
  /** The client sent a `size`; it must equal the new blob's. */
  readonly size?: number
  /** `harakamail.com:trashedFrom: null`: put the node back where it came from. */
  readonly restore?: true
}

export const isEmptyUpdate = (u: UpdateSpec): boolean =>
  Object.keys(u).every((k) => k === 'times') && !Object.keys(u.times).length

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/**
 * A patch applied to the node's current client-visible values (`current`, from `nodeObject` with every property and
 * its `shareWith`). Returns what changes. A property the patch leaves at its current value is no change, which is how
 * a server-set property may appear in a patch (RFC 8620 §5.3).
 */
export function parseUpdate(
  current: Readonly<Record<string, unknown>>,
  patch: Readonly<Record<string, unknown>>,
  r: Resolution & { readonly defaultSubscribed: boolean },
): UpdateSpec {
  const touched = patchedProperties(patch)
  // a principal id that names a prototype key is no principal
  if (Object.keys(patch).some((k) => /^shareWith\/(?:__proto__|constructor|prototype)$/.test(k)))
    throw invalidProperties(['shareWith'])
  const unknown = touched.filter((p) => !FILENODE_PROPERTIES.includes(p))
  if (unknown.length) throw invalidProperties(unknown)
  // an empty `shareWith` stands in for a hidden one, so `shareWith/<id>` patches have a parent to reach into
  const next = applyPatch({ ...current, shareWith: current.shareWith ?? {} }, patch)
  const isFile = current['@type'] === 'File'
  const theirs = new Set(isFile ? DIRECTORY_PROPERTIES : FILE_PROPERTIES)
  const bad: string[] = []
  const out: {
    -readonly [K in keyof UpdateSpec]: UpdateSpec[K]
  } = { times: {} }
  let role: SetError | null = null
  for (const p of touched) {
    const exact = Object.hasOwn(patch, p)
    const want = exact ? patch[p] : next[p]
    if (theirs.has(p)) {
      if (want !== null && want !== undefined) bad.push(p)
      continue
    }
    switch (p) {
      case '@type':
      case 'id':
      case 'changed':
      case 'myRights':
        if (!sameJson(want, current[p])) bad.push(p)
        break
      case 'size':
        if (want !== null && want !== undefined && want !== current.size) {
          if (!Number.isSafeInteger(want) || (want as number) < 0) bad.push(p)
          else out.size = want as number
        }
        break
      case TRASHED_FROM:
        if (want !== null && want !== undefined) bad.push(p)
        else if (current[TRASHED_FROM]) out.restore = true
        break
      case 'parentId': {
        const parent = exact ? parentOf(want, r) : null
        if (parent === null) bad.push(p)
        else if (!('id' in parent && parent.id === (current.parentId ?? null))) out.parent = parent
        break
      }
      case 'name':
        if (typeof want !== 'string' || validateName(want, { topLevel: (next.parentId ?? null) === null })) bad.push(p)
        else if (want !== current.name) out.name = want
        break
      case 'created':
      case 'modified':
      case 'accessed': {
        const ms = want === null || want === undefined ? r.now : parseUtcDate(want)
        if (ms === null) bad.push(p)
        else if (want === null || want === undefined || ms !== parseUtcDate(current[p])) out.times[p] = ms
        break
      }
      case 'blobId':
        if (typeof want !== 'string' || want === '') bad.push(p)
        else if (want !== current.blobId) out.blobId = want
        break
      case 'mediaType': {
        const v = want === null || want === undefined ? DEFAULT_MEDIA_TYPE : want
        if (typeof v !== 'string' || !isMediaType(v)) bad.push(p)
        else if (v !== current.mediaType) out.mediaType = v
        break
      }
      case 'executable': {
        const v = want === null || want === undefined ? false : want
        if (typeof v !== 'boolean') bad.push(p)
        else if (v !== current.executable) out.executable = v
        break
      }
      case 'isSubscribed':
        if (want !== null && typeof want !== 'boolean') bad.push(p)
        else if ((want ?? r.defaultSubscribed) !== current.isSubscribed) out.isSubscribed = want as boolean | null
        break
      case 'shareWith': {
        const map = rightsMap(exact ? want : next.shareWith)
        if (map === null) bad.push(p)
        else if (!sameJson(map, current.shareWith ?? {})) out.shareWith = map
        break
      }
      case 'role':
        if (want !== null && want !== undefined) {
          if (want !== current.role) role = roleError(want)
        } else if (current.role !== null && current.role !== undefined) role = roleError(current.role)
        break
    }
  }
  if (bad.length) throw invalidProperties([...new Set(bad)])
  if (role) throw role
  return out
}
