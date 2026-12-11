import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { BOUNCE_CATEGORIES, type BounceCategory, type EnhancedStatus, type Reply } from '#core'
import type { RE2JS } from 're2js'
import { parse as parseYaml } from 'yaml'
import { compileRegex, known, list, obj, ShapingError, str } from './rules-doc.ts'
import { replyText } from './shaping.ts'

/**
 * Bounce rule packs: data that reads why a recipient failed from the reply (a live SMTP reply, or a DSN's
 * Diagnostic-Code). A pack is versioned YAML or JSON. The operator's packs (config/bounce_rules.yaml, then
 * config/bounce_rules.json) come first, then the shipped provider packs, then the general pack built on RFC 3463;
 * the first rule that matches decides.
 */

export const BOUNCE_PACK_VERSION = 1

export interface BounceRule {
  /** `<pack>/<index>`: `gmail/3`, `bounce_rules.yaml/0`. */
  readonly id: string
  readonly category: BounceCategory
  /** Reply codes (`550`) or classes (`5`); null: any. */
  readonly codes: readonly string[] | null
  /** Enhanced status patterns, `[class, subject, detail]`; `x` is any class, `*` any detail. Null: any. */
  readonly enhanced: readonly (readonly [string, string, string])[] | null
  /** Regexes on `<code> <enhanced> <text>`; any one matching is enough. Empty: no text condition. */
  readonly match: readonly RE2JS[]
}

export interface BouncePack {
  readonly name: string
  readonly rules: readonly BounceRule[]
}

export interface Classification {
  readonly category: BounceCategory
  /** The rule that decided; null when none matched. */
  readonly rule: string | null
}

const PACK_KEYS = ['version', 'pack', 'description', 'sources', 'rules']
const RULE_KEYS = ['category', 'code', 'enhanced', 'match']
const NAME = /^[a-z0-9][a-z0-9_.-]*$/
const CODE = /^[245](?:\d\d)?$/
const ENHANCED_PATTERN = /^([245x])\.(\d{1,3})\.(\d{1,3}|\*)$/
const ENHANCED_AT_START = /^([245])\.(\d{1,3})\.(\d{1,3})(?: +|$)/

/**
 * The text rules see is cut here: the reason is at the start of a reply, and the cost of matching every rule must not
 * grow with what a remote server sends (a reply may be 64 KB).
 */
export const CLASSIFY_TEXT_MAX = 512

/** Recent texts per rule list: a bulk send meets the same reply (one IP, one block) many times in a row. */
const CACHE_MAX = 1000
const caches = new WeakMap<readonly BounceRule[], Map<string, Classification>>()

function rule(v: unknown, pack: string, i: number, at: readonly string[]): BounceRule {
  const o = obj(v, at)
  known(o, RULE_KEYS, at)
  const category = o.category as BounceCategory
  if (typeof category !== 'string' || !Object.hasOwn(BOUNCE_CATEGORIES, category))
    throw new ShapingError([...at, 'category'], `expected one of ${Object.keys(BOUNCE_CATEGORIES).join(', ')}`)
  const codes = list(o.code).map((c, j) => {
    const s = String(c)
    if (!CODE.test(s)) throw new ShapingError([...at, 'code', String(j)], 'expected a reply code (550) or class (5)')
    return s
  })
  const enhanced = list(o.enhanced).map((e, j) => {
    const m = ENHANCED_PATTERN.exec(String(e))
    if (!m)
      throw new ShapingError(
        [...at, 'enhanced', String(j)],
        'expected a status code (5.1.1), x for the class (x.1.1) or * for the detail (5.1.*)',
      )
    return [m[1], m[2], m[3]] as [string, string, string]
  })
  const match = list(o.match).map((m, j) => {
    const p = [...at, 'match', String(j)]
    return compileRegex(str(m, p), p)
  })
  if (!codes.length && !enhanced.length && !match.length) throw new ShapingError(at, 'expected code, enhanced or match')
  return {
    id: `${pack}/${i}`,
    category,
    codes: codes.length ? codes : null,
    enhanced: enhanced.length ? enhanced : null,
    match,
  }
}

/** A pack compiled; `file` names it when it has no `pack` name. An absent or empty file is a pack without rules. */
export function compileBouncePack(v: unknown, file: string): BouncePack {
  const o = obj(v, [])
  if (Object.keys(o).length === 0) return { name: file, rules: [] }
  known(o, PACK_KEYS, [])
  if (o.version !== BOUNCE_PACK_VERSION) throw new ShapingError(['version'], `expected ${BOUNCE_PACK_VERSION}`)
  const name = o.pack === undefined ? file : str(o.pack, ['pack'])
  if (!NAME.test(name) && o.pack !== undefined) throw new ShapingError(['pack'], 'bad name')
  return { name, rules: list(o.rules).map((r, i) => rule(r, name, i, ['rules', String(i)])) }
}

/** Checks one pack and returns it unchanged (the config loader's validation). */
export function validateBouncePack(v: unknown, file: string): unknown {
  compileBouncePack(v, file)
  return v
}

/** The status code and lines of `reply`, with the code read from the first line when the peer did not send it apart. */
function statusOf(reply: Reply): { enhanced: EnhancedStatus | undefined; lines: readonly string[] } {
  if (reply.enhanced !== undefined) return { enhanced: reply.enhanced, lines: reply.lines }
  const m = ENHANCED_AT_START.exec(reply.lines[0] ?? '')
  // a status of another class than the reply code is not its status (RFC 3463 §2)
  if (!m || m[1] !== String(reply.code)[0]) return { enhanced: undefined, lines: reply.lines }
  const enhanced = `${m[1]}.${m[2]}.${m[3]}` as EnhancedStatus
  return { enhanced, lines: reply.lines.map((l) => (l.startsWith(enhanced) ? l.replace(ENHANCED_AT_START, '') : l)) }
}

/** The category of a failed reply: the first rule that matches, else `transient` for a 4xx and `other` for the rest. */
export function classifyReply(rules: readonly BounceRule[], reply: Reply): Classification {
  const code = String(reply.code)
  const { enhanced, lines } = statusOf(reply)
  const text = replyText({ code: reply.code, ...(enhanced && { enhanced }), lines }).slice(0, CLASSIFY_TEXT_MAX)
  let cache = caches.get(rules)
  if (!cache) {
    cache = new Map()
    caches.set(rules, cache)
  }
  const known = cache.get(text)
  if (known) return known
  const decided = decide(rules, code, enhanced?.split('.'), text)
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
  cache.set(text, decided)
  return decided
}

function decide(
  rules: readonly BounceRule[],
  code: string,
  parts: readonly string[] | undefined,
  text: string,
): Classification {
  for (const r of rules) {
    if (r.codes && !r.codes.some((c) => (c.length === 1 ? code[0] === c : code === c))) continue
    if (
      r.enhanced &&
      !(
        parts &&
        r.enhanced.some(([c, s, d]) => (c === 'x' || c === parts[0]) && s === parts[1] && (d === '*' || d === parts[2]))
      )
    )
      continue
    if (r.match.length && !r.match.some((re) => re.test(text))) continue
    return { category: r.category, rule: r.id }
  }
  return { category: code[0] === '4' ? 'transient' : 'other', rule: null }
}

/**
 * A reply as text (one line, a multi-line reply as sent, or a DSN `Diagnostic-Code: smtp; …`) as a reply. Text
 * without a reply code is kept whole, with code 0.
 */
export function parseReplyText(text: string): Reply {
  const t = text
    .trim()
    .replace(/^diagnostic-code:\s*/i, '')
    .replace(/^smtp\s*;\s*/i, '')
  const lines = t.split(/\r?\n/)
  const code = /^\d{3}(?=[ -]|$)/.exec(lines[0] as string)?.[0]
  if (code === undefined) return { code: 0, lines: [lines.map((l) => l.trim()).join(' ')] }
  const reply: Reply = {
    code: Number(code),
    lines: lines.map((l) => (l.startsWith(code) ? l.slice(4) : l).trim()),
  }
  const { enhanced, lines: rest } = statusOf(reply)
  return { ...reply, ...(enhanced && { enhanced }), lines: rest }
}

/** The shipped packs: one file per provider, then `general.yaml` last. */
export const BOUNCE_PACKS_DIR = path.join(import.meta.dirname, '..', '..', 'data', 'outbound', 'bounce')

let shipped: readonly BounceRule[] | null = null

/** The rules of every shipped pack, in order; compiled once. */
export function shippedBounceRules(): readonly BounceRule[] {
  if (shipped) return shipped
  const files = readdirSync(BOUNCE_PACKS_DIR)
    .filter((f) => f.endsWith('.yaml') && f !== 'general.yaml')
    .sort()
  shipped = [...files, 'general.yaml'].flatMap(
    (f) => compileBouncePack(parseYaml(readFileSync(path.join(BOUNCE_PACKS_DIR, f), 'utf8')), f).rules,
  )
  return shipped
}
