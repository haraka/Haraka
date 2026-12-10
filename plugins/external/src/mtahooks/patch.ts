import { isDeepStrictEqual } from 'node:util'
import type { JsonPatchOperation } from '@haraka/core'

export class PatchError extends Error {}

/** RFC 6901: `/a/b~1c` → ['a', 'b/c']. */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function parsePointer(pointer: string): string[] {
  if (pointer === '') return []
  if (!pointer.startsWith('/')) throw new PatchError(`bad JSON pointer '${pointer}'`)
  const tokens = pointer
    .slice(1)
    .split('/')
    .map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'))
  for (const t of tokens) if (FORBIDDEN_KEYS.has(t)) throw new PatchError(`forbidden property '${t}'`)
  return tokens
}

type Container = Record<string, unknown> | unknown[]

const isContainer = (v: unknown): v is Container => typeof v === 'object' && v !== null

function arrayIndex(arr: unknown[], token: string, forAdd: boolean): number {
  if (forAdd && token === '-') return arr.length
  if (!/^(0|[1-9]\d*)$/.test(token)) throw new PatchError(`bad array index '${token}'`)
  const i = Number(token)
  if (i > arr.length || (!forAdd && i === arr.length)) throw new PatchError(`array index ${i} out of range`)
  return i
}

/** The parent container of a location and the last token. */
function locate(doc: unknown, tokens: readonly string[]): { parent: Container; key: string } {
  let node = doc
  for (const t of tokens.slice(0, -1)) {
    if (!isContainer(node)) throw new PatchError(`path not found at '${t}'`)
    node = Array.isArray(node)
      ? node[arrayIndex(node, t, false)]
      : Object.hasOwn(node, t)
        ? (node as Record<string, unknown>)[t]
        : undefined
    if (node === undefined) throw new PatchError(`path not found at '${t}'`)
  }
  if (!isContainer(node)) throw new PatchError('path not found')
  return { parent: node, key: tokens[tokens.length - 1] as string }
}

function get(doc: unknown, tokens: readonly string[]): unknown {
  if (tokens.length === 0) return doc
  const { parent, key } = locate(doc, tokens)
  const v = Array.isArray(parent)
    ? parent[arrayIndex(parent, key, false)]
    : Object.hasOwn(parent, key)
      ? parent[key]
      : undefined
  if (v === undefined) throw new PatchError(`path not found: /${tokens.join('/')}`)
  return v
}

function add(doc: unknown, tokens: readonly string[], value: unknown): unknown {
  if (tokens.length === 0) return value
  const { parent, key } = locate(doc, tokens)
  if (Array.isArray(parent)) parent.splice(arrayIndex(parent, key, true), 0, value)
  else parent[key] = value
  return doc
}

function remove(doc: unknown, tokens: readonly string[]): unknown {
  if (tokens.length === 0) throw new PatchError('cannot remove the whole document')
  const { parent, key } = locate(doc, tokens)
  if (Array.isArray(parent)) parent.splice(arrayIndex(parent, key, false), 1)
  else {
    if (!Object.hasOwn(parent, key)) throw new PatchError(`path not found: /${tokens.join('/')}`)
    delete parent[key]
  }
  return doc
}

/**
 * RFC 6902 on a copy of `doc`: the operations in order, all or nothing. Throws PatchError on a failed operation or
 * test.
 */
export function applyPatch<T>(doc: T, ops: readonly JsonPatchOperation[]): T {
  if (!Array.isArray(ops)) throw new PatchError('a patch is an array')
  let out: unknown = structuredClone(doc)
  for (const op of ops) {
    if (typeof op !== 'object' || op === null || typeof op.path !== 'string') throw new PatchError('bad operation')
    const path = parsePointer(op.path)
    switch (op.op) {
      case 'add':
        out = add(out, path, structuredClone(op.value))
        break
      case 'remove':
        out = remove(out, path)
        break
      case 'replace':
        get(out, path)
        out = add(remove(out, path), path, structuredClone(op.value))
        break
      case 'move': {
        const from = parsePointer(op.from)
        if (op.path.startsWith(`${op.from}/`)) throw new PatchError('cannot move a value into itself')
        const v = get(out, from)
        out = add(remove(out, from), path, v)
        break
      }
      case 'copy':
        out = add(out, path, structuredClone(get(out, parsePointer(op.from))))
        break
      case 'test':
        if (!isDeepStrictEqual(get(out, path), op.value)) throw new PatchError(`test failed at ${op.path}`)
        break
      default:
        throw new PatchError(`unknown operation '${(op as { op: unknown }).op}'`)
    }
  }
  return out as T
}
