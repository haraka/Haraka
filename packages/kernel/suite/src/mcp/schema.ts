import { isObject } from './protocol.ts'

/** The JSON Schema 2020-12 subset tool inputs use; `validate` checks exactly these keywords. */
export interface JsonSchema {
  readonly type?: 'object' | 'string' | 'integer' | 'number' | 'boolean' | 'array'
  readonly description?: string
  readonly properties?: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean | JsonSchema
  readonly items?: JsonSchema
  readonly enum?: readonly (string | number)[]
  readonly minimum?: number
  readonly maximum?: number
  readonly minLength?: number
  readonly maxLength?: number
  readonly maxItems?: number
  readonly format?: string
  readonly default?: unknown
}

const typeOf = (v: unknown): string => {
  if (Array.isArray(v)) return 'array'
  if (v === null) return 'null'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}

/** Problems with `value` against `schema`, as `path: message`; empty when it conforms. */
export function validate(schema: JsonSchema, value: unknown, path = 'arguments'): string[] {
  const out: string[] = []
  const t = typeOf(value)
  if (schema.type && !(t === schema.type || (schema.type === 'number' && t === 'integer'))) {
    return [`${path}: expected ${schema.type}, got ${t}`]
  }
  if (schema.enum && !schema.enum.includes(value as string | number))
    out.push(`${path}: must be one of ${schema.enum.join(', ')}`)
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) out.push(`${path}: below ${schema.minimum}`)
    if (schema.maximum !== undefined && value > schema.maximum) out.push(`${path}: above ${schema.maximum}`)
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength)
      out.push(`${path}: shorter than ${schema.minLength}`)
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      out.push(`${path}: longer than ${schema.maxLength}`)
  }
  if (Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      out.push(`${path}: more than ${schema.maxItems} items`)
    if (schema.items) for (const [i, v] of value.entries()) out.push(...validate(schema.items, v, `${path}[${i}]`))
  }
  if (isObject(value)) {
    // own properties only: an inherited name (`toString`, `__proto__`) is neither present nor a declared property
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) out.push(`${path}.${key}: required`)
    for (const [key, v] of Object.entries(value)) {
      const sub = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined
      if (sub) out.push(...validate(sub, v, `${path}.${key}`))
      else if (schema.additionalProperties === false) out.push(`${path}.${key}: unknown property`)
      else if (isObject(schema.additionalProperties))
        out.push(...validate(schema.additionalProperties, v, `${path}.${key}`))
    }
  }
  return out
}
