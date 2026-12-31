import {
  accept,
  type Decision,
  discard,
  disconnect,
  type EnhancedStatus,
  type FindingRef,
  quarantine,
  reject,
  tempfail,
} from '../decision.ts'
import { HarakaError } from '../errors.ts'
import type { PluginName } from '../ids.ts'
import type { FindingValue, PolicyVerb } from '../plugin.ts'

const VERBS = new Set<PolicyVerb>(['accept', 'reject', 'tempfail', 'disconnect', 'discard', 'quarantine', 'ignore'])
const ENHANCED = /^[245]\.\d{1,3}\.\d{1,3}$/

/** A compiled `[policy]` rule: `null` is `ignore` (the rule matched; no decision, and the code policy is skipped). */
export type CompiledRule = Decision | null

function invalid(check: string, key: string, value: string, why: string): HarakaError {
  return new HarakaError('POLICY_RULE_INVALID', `${check} [policy] ${key} = ${value}: ${why}`)
}

/**
 * Parses `verb [code [enhanced [text…]]]` (00 §9.2). The code class must fit the verb (reject 5xx, tempfail 4xx) and
 * the enhanced code's class must equal the code's first digit (RFC 3463).
 */
export function compileRule(check: string, key: string, value: string): CompiledRule {
  const [verb = '', code, enhanced, ...words] = value.trim().split(/\s+/)
  if (!VERBS.has(verb as PolicyVerb)) throw invalid(check, key, value, `unknown verb '${verb}'`)
  const text = words.length ? words.join(' ') : `${check}: ${key}`
  const n = code === undefined ? undefined : Number(code)
  if (n !== undefined && !(Number.isInteger(n) && n >= 200 && n <= 599)) {
    throw invalid(check, key, value, `bad reply code '${code}'`)
  }
  if (enhanced !== undefined && (!ENHANCED.test(enhanced) || enhanced[0] !== String(n)[0])) {
    throw invalid(check, key, value, `bad enhanced status '${enhanced}'`)
  }
  const enh = enhanced as EnhancedStatus | undefined
  switch (verb as PolicyVerb) {
    case 'ignore':
      return null
    case 'accept':
      return words.length ? accept(text) : accept()
    case 'reject':
      if (n !== undefined && Math.floor(n / 100) !== 5) throw invalid(check, key, value, 'reject needs a 5xx code')
      return reject(n ?? 550, enh ?? '5.7.1', text)
    case 'tempfail':
      if (n !== undefined && Math.floor(n / 100) !== 4) throw invalid(check, key, value, 'tempfail needs a 4xx code')
      return tempfail(n ?? 451, enh ?? '4.7.1', text)
    case 'disconnect':
      return n === undefined ? disconnect() : disconnect(n, enh, text)
    case 'discard':
      return discard(text)
    case 'quarantine':
      return quarantine(text)
  }
}

export function compileRules(
  check: string,
  ...layers: (Readonly<Record<string, string>> | undefined)[]
): ReadonlyMap<string, CompiledRule> {
  const merged: Record<string, string> = Object.assign({}, ...layers)
  const out = new Map<string, CompiledRule>()
  for (const [key, value] of Object.entries(merged)) {
    if (!key.includes('=')) throw invalid(check, key, value, 'a rule key is finding=value')
    out.set(key, compileRule(check, key, value))
  }
  return out
}

/** What a rule is compared with: the value, each element of an array, each key of a map. */
export function findingMembers(value: FindingValue): readonly unknown[] {
  if (Array.isArray(value)) return value
  if (value !== null && typeof value === 'object') return Object.keys(value)
  return [value]
}

/** Most map keys a recorded decision keeps; the findings store keeps the whole map. */
const MAX_REF_KEYS = 64

/** A finding as `decidedBy` records it: a map becomes its first keys, so the record stays small and serialisable. */
export function findingRef(check: PluginName, key: string, value: FindingValue): FindingRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { check, key, value }
  return { check, key, value: Object.keys(value).slice(0, MAX_REF_KEYS) }
}

/** The first rule matching a finding, in finding order; an array finding matches on any element, a map on any key. */
export function matchRule(
  rules: ReadonlyMap<string, CompiledRule>,
  findings: Readonly<Record<string, FindingValue>>,
): { readonly key: string; readonly value: FindingValue; readonly rule: CompiledRule } | undefined {
  if (rules.size === 0) return undefined
  for (const [name, value] of Object.entries(findings)) {
    for (const v of findingMembers(value)) {
      const key = `${name}=${String(v)}`
      const rule = rules.get(key)
      if (rule !== undefined) return { key, value, rule }
    }
  }
  return undefined
}
