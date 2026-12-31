import fs from 'node:fs'
import path from 'node:path'
import * as constants from '@haraka/constants'
import type { Action, Decision, HookInfo } from 'haraka/core'
import { legacyDecision, type LegacyResult } from 'haraka/v3'
import { suite } from 'haraka-suite'
import { createHookTable } from '../../packages/kernel/haraka/src/hook-table.ts'
import { type V3Signature, v3FirstArg, v3Hooks, v3NoParams } from '../../packages/kernel/haraka/src/legacy/hooks.ts'
import { packageOf, sourceFiles, sourceText } from './config.ts'
import { code, GENERATED, jsdoc } from './markdown.ts'

const ROOT = path.resolve(import.meta.dirname, '../..')

export interface Member {
  readonly name: string
  /** A property's type; a method's signature from its parameters on. */
  readonly type: string
  readonly doc: string
  readonly method?: boolean
  readonly optional?: boolean
}

/** What opens a member: `readonly name?:`, `name?(`/`name<T>(` for a method, or an index signature `[key: string]:`. */
const MEMBER = /^(?:readonly\s+)?(?:\[(\w+: \w+)\]\??:\s*|(\w+)(\??)(?:(:)\s*|(?=[(<])))/

/** The `extends` list and the members of `export interface <name>`, read from source (no compiler API for tooling). */
export function interfaceOf(text: string, name: string): { extends: string[]; heritage: string[]; members: Member[] } {
  const head = new RegExp(`export interface ${name}\\b(?:<[^{]*?>)?\\s*(?:extends\\s+([^{]*))?\\{`).exec(text)
  if (head === null) throw new Error(`no interface ${name}`)
  const heritage = splitTop(head[1] ?? '')
  const members: Member[] = []
  let doc = ''
  let depth = 0
  let current: { name: string; start: number; method: boolean; optional: boolean } | null = null
  for (let i = head.index + head[0].length; i < text.length; i++) {
    const ch = text[i] as string
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i)
      if (end < 0) throw new Error(`${name}: unterminated comment`)
      if (depth === 0 && current === null && text.startsWith('/**', i)) doc = jsdoc(text.slice(i + 3, end))
      i = end + 1
      continue
    }
    if (depth === 0 && current === null) {
      if (ch === '}') break
      const m = MEMBER.exec(text.slice(i, i + 100))
      if (m) {
        const key = m[1] === undefined ? (m[2] as string) : `[${m[1]}]`
        current = {
          name: key,
          start: i + m[0].length,
          method: m[2] !== undefined && m[4] === undefined,
          optional: m[3] === '?',
        }
        i += m[0].length - 1
      }
      continue
    }
    if (text.startsWith('=>', i)) i++
    else if ('<([{'.includes(ch)) depth++
    else if ('>)]}'.includes(ch)) depth--
    else if (depth === 0 && (ch === '\n' || ch === ';') && current !== null) {
      const { name: memberName, method, optional } = current
      members.push({
        name: memberName,
        type: oneLine(text.slice(current.start, i)),
        doc,
        ...(method && { method }),
        ...(optional && { optional }),
      })
      current = null
      doc = ''
    }
  }
  return {
    extends: heritage.map((p) => p.replace(/<.*$/, '')),
    heritage,
    members,
  }
}

/** A type on one line; the line breaks between the members of an object type become `; `. */
export function oneLine(type: string): string {
  return type
    .trim()
    .replace(/(\S)[^\S\n]*\n\s*(\S)/g, (_all, before: string, after: string) =>
      /[{(<,;|&:]/.test(before) || /[})>|&,;.:]/.test(after) ? `${before} ${after}` : `${before}; ${after}`,
    )
    .replace(/\s+/g, ' ')
    .replace(/\( /g, '(')
    .replace(/,? \)/g, ')')
}

/** A comma list split at its top level: `A<B, C>, D` → `['A<B, C>', 'D']`. */
export function splitTop(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if ('<([{'.includes(ch)) depth++
    else if ('>)]}'.includes(ch) && text[i - 1] !== '=') depth--
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  out.push(text.slice(start).trim())
  return out.filter(Boolean)
}

/** A generic's top-level arguments: `A<B, C<D, E>>` → `['B', 'C<D, E>']`. */
export function typeArgs(type: string): { name: string; args: string[] } {
  const open = type.indexOf('<')
  const args: string[] = []
  let depth = 0
  let start = open + 1
  for (let i = start; i < type.length - 1; i++) {
    const ch = type[i] as string
    if ('<([{'.includes(ch)) depth++
    else if ('>)]}'.includes(ch) && type[i - 1] !== '=') depth--
    else if (ch === ',' && depth === 0) {
      args.push(type.slice(start, i).trim())
      start = i + 1
    }
  }
  args.push(type.slice(start, -1).trim())
  return { name: type.slice(0, open), args: args.filter(Boolean) }
}

export interface HookDoc {
  readonly name: string
  readonly kind: string
  readonly context: string
  readonly args: string
  readonly value?: string
  readonly doc: string
}

/** `DecideSpec<K, Args, D>` and its siblings: where the context, arguments and value sit. */
export function hookDoc(member: Member): HookDoc {
  const { name: spec, args } = typeArgs(member.type)
  const [context = '', second, third] = args
  const kind = spec.replace(/Spec$/, '').toLowerCase()
  const tuple = kind === 'transform' ? third : second
  return {
    name: member.name,
    kind,
    context,
    args: tuple === undefined ? '' : tuple.replace(/^\[|\]$/g, ''),
    ...((kind === 'provide' || kind === 'transform') && { value: kind === 'provide' ? third : second }),
    doc: member.doc,
  }
}

/** Every `export interface` in package source, by name. */
export function interfaces(): Map<string, string> {
  const out = new Map<string, string>()
  for (const file of sourceFiles())
    for (const m of sourceText(file).matchAll(/export interface (\w+)/g)) out.set(m[1] as string, file)
  return out
}

/** The hook maps a composed interface extends, depth first: `SuiteHooks` → `CoreHooks`, `SmtpHooks`, …. */
export function hookMaps(root: string, where = interfaces()): { map: string; source: string; hooks: HookDoc[] }[] {
  const source = where.get(root) as string
  const parsed = interfaceOf(sourceText(source), root)
  if (parsed.extends.length === 0) return [{ map: root, source, hooks: parsed.members.map(hookDoc) }]
  return parsed.extends.flatMap((parent) => hookMaps(parent, where))
}

const V3_CODES = {
  OK: constants.ok,
  DENY: constants.deny,
  DENYSOFT: constants.denysoft,
  DENYDISCONNECT: constants.denydisconnect,
  DENYSOFTDISCONNECT: constants.denysoftdisconnect,
  DISCONNECT: constants.disconnect,
  DELAY: constants.delay,
} as const

const outcome = (d: Decision | object): string => {
  if (!('action' in d)) return 'the value'
  const r = d as { action: string; code?: number; disconnect?: boolean }
  return [r.action, r.code, r.disconnect ? 'and disconnect' : ''].filter(Boolean).join(' ')
}

/** What each v3 return code does at a hook: the hook's own `<hook>_respond`, else the generic mapping. */
export function v3Codes(hook: string, sig: V3Signature, decisions: readonly Action[]): string[] {
  const out: string[] = []
  // a transform hook's first argument is the value it transforms: route's is a Destination
  const args =
    hook === 'route' ? [{ class: 'remote', domain: 'example.com', transport: 'smtp', relay: null }] : ['example.com']
  for (const [name, retval] of Object.entries(V3_CODES)) {
    const msg = name === 'OK' ? 'mx.example.com' : name === 'DELAY' || name === 'DENYSOFT' ? '60' : 'text'
    const r: LegacyResult = { hook, retval, msg, plugin: null, method: null }
    const d = sig.answer ? sig.answer(r, args) : legacyDecision(hook, r)
    if (d === undefined || (!sig.answer && !decisions.includes((d as { action: Action }).action))) continue
    out.push(`${code(name)} → ${outcome(d)}`)
  }
  return out
}

function v3Params(sig: V3Signature, hook: HookDoc): string {
  if (sig.params === v3NoParams) return ''
  if (sig.params === v3FirstArg) {
    const first = hook.args.split(',')[0]?.trim()
    return first ? code(first) : ''
  }
  if (sig.doc === undefined) throw new Error(`v3Hooks ${hook.name}: params without a doc`)
  return sig.doc
}

const returns = (h: HookDoc, info: HookInfo<never>): string => {
  const decisions = (info.decisions ?? []).map(code)
  const value =
    h.kind === 'provide'
      ? [`a ${code(h.value as string)}`]
      : h.kind === 'transform'
        ? [`a new ${code(h.value as string)}`]
        : []
  const all = [...value, ...decisions]
  return all.length ? all.join(', ') : 'nothing'
}

/** Kinds as core documents them: the bullets of `HookKind`'s comment. */
function kinds(): string[] {
  const text = fs.readFileSync(path.join(ROOT, 'packages/kernel/haraka/src/core/hooks.ts'), 'utf8')
  const block = /\/\*\*([\s\S]*?)\*\/\s*export type HookKind/.exec(text)?.[1] ?? ''
  return block
    .split(/\n\s*\* - /)
    .slice(1)
    .map((b) => `- ${jsdoc(b)}`)
}

export async function hooksPage(): Promise<string> {
  const table = createHookTable(() => undefined as never, suite.hooks) as unknown as Record<string, HookInfo<never>>
  const v3 = v3Hooks(new WeakMap())
  const maps = hookMaps('SuiteHooks')
  const parts = [
    '# Hooks reference',
    GENERATED('the hook maps (TypeScript interfaces), the hook table and the v3 hook table'),
    [
      "Every hook a server fires, by hook map, in the order the map declares them, which follows a session's phases;",
      'command hooks (`vrfy`, `noop`, `rset`, `quit`) run when the client sends the command.',
      'A native handler is `(ctx, ...arguments)`; returning nothing continues. A v3 plugin registers',
      '`hook_<name>(next, <object>, params)` and answers with `next(<code>, msg)`; `CONT` continues.',
      'The maps of IMAP, the store, local delivery and groupware fire only in haraka-suite.',
    ].join('\n'),
    '## Hook kinds',
    kinds().join('\n'),
  ]
  for (const { map, source, hooks } of maps) {
    parts.push(`## ${code(map)}`, `From ${code(packageOf(source))}.`)
    for (const h of hooks) {
      const info = table[h.name]
      if (info === undefined) throw new Error(`${map}.${h.name} is not in the hook table`)
      const lines = [
        `- Kind: ${h.kind}; context: ${code(h.context)}`,
        `- Arguments: ${h.args ? code(h.args) : 'none'}`,
        `- Returns: ${returns(h, info)}`,
      ]
      const sig = v3[h.name]
      if (sig) {
        const params = v3Params(sig, h)
        const codes = v3Codes(h.name, sig, info.decisions ?? [])
        lines.push(
          `- v3: ${code(`hook_${h.name}(next, ${sig.on}${params ? ', params' : ''})`)}${params ? `, params: ${params}` : ''}${codes.length ? `; ${codes.join(', ')}` : ''}`,
        )
      }
      parts.push(`### ${h.name}`, [h.doc, lines.join('\n')].filter(Boolean).join('\n\n'))
    }
  }
  return `${parts.join('\n\n')}\n`
}
