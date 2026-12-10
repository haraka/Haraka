/** JSON for golden files: bytes as latin1 text, maps as entry lists, bigints as strings. */
export function toJson(value: unknown): unknown {
  if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString('latin1') }
  if (value instanceof Map) return { map: [...value].map(([k, v]) => [k, toJson(v)]) }
  if (value instanceof Set) return { set: [...value].map(toJson) }
  if (typeof value === 'bigint') return { bigint: value.toString() }
  if (Array.isArray(value)) return value.map(toJson)
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJson(v)]))
  return value
}
