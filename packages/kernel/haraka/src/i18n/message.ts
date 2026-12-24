import { formatNumber, pluralRules } from './format.ts'
import type { DisplayLocale } from './locale.ts'

/** `one` covers 0 and 1 in fr-CA; `many` (millions in fr-CA) falls back to `other`. */
export interface PluralMessage {
  readonly one: string
  readonly other: string
  readonly many?: string
}

export type Message = string | PluralMessage

export type Catalog = { readonly [key: string]: Message }

/** What a translation must be to stand for the English catalog `E`: the same keys, each the same kind of message. */
export type Translation<E extends Catalog> = {
  readonly [K in keyof E]: E[K] extends string ? string : PluralMessage
}

type NamesOf<S extends string> = S extends `${string}{${infer N}}${infer Rest}`
  ? (N extends '' | `${string} ${string}` ? never : N) | NamesOf<Rest>
  : never

/** The `{name}` placeholders of a message type; a plural message adds `count`. */
export type PlaceholdersOf<M> = M extends string
  ? NamesOf<M>
  : M extends { readonly one: infer One extends string; readonly other: infer Other extends string }
    ?
        | 'count'
        | NamesOf<One>
        | NamesOf<Other>
        | (M extends { readonly many: infer Many extends string } ? NamesOf<Many> : never)
    : never

/** A number is formatted as a quantity in the message's locale; pass a string to print digits as they are. */
export type Value = string | number

export type Values = { readonly [name: string]: Value | undefined }

/** Required values of `t`: one per placeholder; the `count` of a plural message is a number. */
export type ValuesOf<M> = {
  readonly [N in PlaceholdersOf<M>]: M extends string ? Value : N extends 'count' ? number : Value
}

/** A piece of a message: text, or the place of a placeholder the caller fills with an element. */
export type Part = string | { readonly slot: string }

type Token = string | { readonly name: string }

const isNameChar = (c: string) =>
  (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_'

const tokenCache = new Map<string, readonly Token[]>()

/** Splits a message into text and `{name}` placeholders; braces around anything else are text. */
export function tokenize(message: string): readonly Token[] {
  const cached = tokenCache.get(message)
  if (cached) return cached
  const out: Token[] = []
  let text = ''
  let i = 0
  while (i < message.length) {
    const close = message[i] === '{' ? message.indexOf('}', i) : -1
    const name = close < 0 ? '' : message.slice(i + 1, close)
    let valid = name !== ''
    for (let k = 0; valid && k < name.length; k++) valid = isNameChar(name[k] as string)
    if (valid) {
      if (text) out.push(text)
      text = ''
      out.push({ name })
      i = close + 1
    } else text += message[i++]
  }
  if (text) out.push(text)
  tokenCache.set(message, out)
  return out
}

/** The distinct placeholder names of a message, in order of first use. */
export function placeholders(message: Message): string[] {
  const forms = (typeof message === 'string' ? [message] : [message.one, message.other, message.many]).filter(
    (form): form is string => typeof form === 'string',
  )
  const names = new Set<string>()
  if (typeof message !== 'string') names.add('count')
  for (const form of forms) for (const token of tokenize(form)) if (typeof token !== 'string') names.add(token.name)
  return [...names]
}

/** The text of a message for `count` (a plain string is returned as it is). */
export function pluralForm(locale: DisplayLocale, message: Message, count: unknown): string {
  if (typeof message === 'string') return message
  if (typeof count !== 'number' || Number.isNaN(count)) throw new TypeError('a plural message needs a numeric count')
  const category = pluralRules(locale).select(count)
  if (category === 'one') return message.one
  return (category === 'many' ? message.many : undefined) ?? message.other
}

/**
 * The parts of `form` with values filled in. A placeholder without a value is a slot when `slots` is set, else a
 * missing-value error, which `strict` throws and production leaves as the `{name}` text.
 */
export function fillParts(
  locale: DisplayLocale,
  form: string,
  values: Values,
  slots: boolean,
  strict: boolean,
  where: string,
): Part[] {
  const out: Part[] = []
  let text = ''
  for (const token of tokenize(form)) {
    if (typeof token === 'string') {
      text += token
      continue
    }
    const value = values[token.name]
    if (typeof value === 'string') text += value
    else if (typeof value === 'number') text += formatNumber(locale, value)
    else if (slots) {
      if (text) out.push(text)
      text = ''
      out.push({ slot: token.name })
    } else if (strict) throw new Error(`i18n: no value for {${token.name}} in ${where}`)
    else text += `{${token.name}}`
  }
  if (text) out.push(text)
  return out
}

/** Fills the slots of `parts` with `elements` (any type); a slot without an element stays as `{name}` text. */
export function fillSlots<T>(
  parts: readonly Part[],
  elements: { readonly [slot: string]: T | undefined },
): (string | T)[] {
  return parts.map((part) => (typeof part === 'string' ? part : (elements[part.slot] ?? `{${part.slot}}`)))
}

const HTML_ESCAPES: { readonly [c: string]: string } = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** `text` safe inside HTML text and attribute values. */
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] as string)

/**
 * A message as HTML for a server-rendered page: the text around the slots is escaped, each slot takes `html` that the
 * caller has already made safe (an element around an escaped name).
 */
export const markup = (parts: readonly Part[], html: { readonly [slot: string]: string }): string =>
  fillSlots(
    parts.map((part) => (typeof part === 'string' ? escapeHtml(part) : part)),
    html,
  ).join('')
