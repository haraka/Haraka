/**
 * The filter rule builder's Sieve (RFC 5228). `generate` writes one script for a list of rules; `parse` reads back
 * only scripts `generate` wrote, by their marker line, and returns null for anything else (a hand-written or edited
 * script opens in the raw editor instead).
 */

import { isSlug, labelKeyword } from './labels.ts'

export type RuleField = 'from' | 'to' | 'subject'

export type Condition =
  | { readonly kind: 'header'; readonly field: RuleField; readonly op: 'contains' | 'is'; readonly value: string }
  | {
      readonly kind: 'header'
      readonly field: 'custom'
      readonly name: string
      readonly op: 'contains' | 'is'
      readonly value: string
    }
  | { readonly kind: 'attachment' }
  | { readonly kind: 'size'; readonly op: 'over' | 'under'; readonly kb: number }

export type Action =
  | { readonly kind: 'move'; readonly mailbox: string }
  | { readonly kind: 'read' }
  | { readonly kind: 'flag' }
  /** Adds the label keyword `$label.<slug>`; the slug never changes when the label is renamed. */
  | { readonly kind: 'label'; readonly slug: string }
  | { readonly kind: 'discard' }
  | { readonly kind: 'redirect'; readonly address: string; readonly copy: boolean }

export interface Rule {
  readonly name: string
  readonly enabled: boolean
  /** `all`: every condition must hold; `any`: one is enough. */
  readonly match: 'all' | 'any'
  readonly conditions: readonly Condition[]
  readonly actions: readonly Action[]
  /** Skip the rules after this one when it matches. */
  readonly stop: boolean
}

export const MARKER = '# Haraka webmail filters v1'

/** Whether an enabled rule files into one of `paths` (the snoozed folder, which only snoozing fills). */
export const movesInto = (rule: Rule, paths: ReadonlySet<string>): boolean =>
  rule.enabled && rule.actions.some((a) => a.kind === 'move' && paths.has(a.mailbox))

/** RFC 5228 §2.4.2: backslash and double quote are the only escapes. */
export const quote = (s: string): string => `"${s.replace(/[\\"]/g, '\\$&')}"`

const HEADERS: Readonly<Record<RuleField, string>> = { from: '"from"', to: '["to", "cc"]', subject: '"subject"' }

function test(c: Condition): string {
  switch (c.kind) {
    case 'header':
      return c.field === 'custom'
        ? `header :${c.op} ${quote(c.name)} ${quote(c.value)}`
        : c.field === 'subject'
          ? `header :${c.op} ${HEADERS.subject} ${quote(c.value)}`
          : `address :${c.op} ${HEADERS[c.field]} ${quote(c.value)}`
    case 'attachment':
      // RFC 5173 :raw keeps the MIME headers of the parts, where attachments announce themselves
      return 'body :raw :contains "Content-Disposition: attachment"'
    case 'size':
      return `size :${c.op} ${Math.max(0, Math.floor(c.kb))}K`
  }
}

function needs(rules: readonly Rule[]): string[] {
  const all = rules.filter((r) => r.enabled)
  const actions = all.flatMap((r) => r.actions)
  const out: string[] = []
  if (actions.some((a) => a.kind === 'move')) out.push('fileinto', 'mailbox')
  if (actions.some((a) => a.kind === 'read' || a.kind === 'flag' || a.kind === 'label')) out.push('imap4flags')
  if (actions.some((a) => a.kind === 'redirect' && a.copy)) out.push('copy')
  if (all.some((r) => r.conditions.some((c) => c.kind === 'attachment'))) out.push('body')
  return out
}

function block(r: Rule): string[] {
  const lines: string[] = []
  const flags = [
    ...(r.actions.some((a) => a.kind === 'read') ? ['\\\\Seen'] : []),
    ...(r.actions.some((a) => a.kind === 'flag') ? ['\\\\Flagged'] : []),
    ...new Set(r.actions.flatMap((a) => (a.kind === 'label' ? [labelKeyword(a.slug)] : []))),
  ]
  const moves = r.actions.filter((a) => a.kind === 'move')
  if (flags.length && !moves.length) lines.push(`addflag "${flags.join(' ')}";`)
  for (const a of r.actions) {
    if (a.kind === 'move')
      lines.push(`fileinto :create${flags.length ? ` :flags "${flags.join(' ')}"` : ''} ${quote(a.mailbox)};`)
    if (a.kind === 'redirect') lines.push(`redirect${a.copy ? ' :copy' : ''} ${quote(a.address)};`)
  }
  if (r.actions.some((a) => a.kind === 'discard')) lines.push('discard;')
  if (r.stop) lines.push('stop;')
  return lines
}

export function generate(rules: readonly Rule[]): string {
  const out = [MARKER, '# Edit these rules in the webmail; a change made here turns this script into a raw one.']
  const req = needs(rules)
  if (req.length) out.push(`require [${req.map(quote).join(', ')}];`)
  for (const r of rules) {
    out.push('', `# rule ${JSON.stringify(r)}`)
    if (!r.enabled) continue
    const tests = r.conditions.map(test)
    const cond =
      tests.length === 0
        ? 'true'
        : tests.length === 1
          ? (tests[0] as string)
          : `${r.match === 'all' ? 'allof' : 'anyof'} (${tests.join(', ')})`
    out.push(`if ${cond} {`, ...block(r).map((l) => `  ${l}`), '}')
  }
  return `${out.join('\n')}\n`
}

const FIELDS = new Set(['from', 'to', 'subject'])

function validRule(v: unknown): v is Rule {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  return (
    typeof r.name === 'string' &&
    typeof r.enabled === 'boolean' &&
    (r.match === 'all' || r.match === 'any') &&
    typeof r.stop === 'boolean' &&
    Array.isArray(r.conditions) &&
    Array.isArray(r.actions) &&
    r.conditions.every((c: Record<string, unknown>) =>
      c.kind === 'header'
        ? (FIELDS.has(c.field as string) ||
            (c.field === 'custom' && typeof c.name === 'string' && /^[!-9;-~]+$/.test(c.name))) &&
          (c.op === 'contains' || c.op === 'is') &&
          typeof c.value === 'string'
        : c.kind === 'attachment' ||
          (c.kind === 'size' && (c.op === 'over' || c.op === 'under') && typeof c.kb === 'number'),
    ) &&
    r.actions.every((a: Record<string, unknown>) =>
      a.kind === 'move'
        ? typeof a.mailbox === 'string'
        : a.kind === 'redirect'
          ? typeof a.address === 'string' && typeof a.copy === 'boolean'
          : a.kind === 'label'
            ? typeof a.slug === 'string' && isSlug(a.slug)
            : a.kind === 'read' || a.kind === 'flag' || a.kind === 'discard',
    )
  )
}

/**
 * The rules of a script `generate` wrote; null for any other script. The script must be exactly what `generate`
 * makes of the rules it records, so a hand edit is never silently dropped by the next save.
 */
export function parse(script: string): Rule[] | null {
  if (!script.startsWith(`${MARKER}\n`)) return null
  const rules: Rule[] = []
  for (const line of script.split('\n')) {
    if (!line.startsWith('# rule ')) continue
    let value: unknown
    try {
      value = JSON.parse(line.slice('# rule '.length))
    } catch {
      return null
    }
    if (!validRule(value)) return null
    rules.push(value)
  }
  return generate(rules) === script ? rules : null
}

/** A new rule as the editor starts it. The name is saved into the script, so the caller writes it in the creator's language. */
export function emptyRule(name: string): Rule {
  return {
    name,
    enabled: true,
    match: 'all',
    conditions: [{ kind: 'header', field: 'from', op: 'contains', value: '' }],
    actions: [{ kind: 'move', mailbox: 'INBOX' }],
    stop: true,
  }
}
