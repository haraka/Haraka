import fs from 'node:fs'
import path from 'node:path'
import { check } from 'recheck'
import { fileRegexLiterals, type RegexLiteral } from './extract.ts'

/** A reviewed super-linear literal: its input is trusted or bounded (`why` says which). */
export interface Accepted {
  readonly file: string
  readonly source: string
  readonly flags: string
  readonly why: string
}

export interface Finding {
  readonly literal: RegexLiteral
  /** `vulnerable`: recheck found an attack string; `unknown`: it could not decide in time. */
  readonly status: 'vulnerable' | 'unknown'
  readonly complexity: string | null
  readonly attack: string | null
}

/**
 * recheck (MIT): automaton analysis with fuzzing as the fallback; `g` and `y` do not change matching cost. Its step
 * limits bound the work; its time limits are off, so a loaded machine cannot turn a verdict into `unknown`.
 */
const UNTIMED = { timeout: null, attackTimeout: null, incubationTimeout: null, seedingTimeout: null }

async function recheck(source: string, flags: string): Promise<Omit<Finding, 'literal'> | null> {
  const r = await check(source, flags.replace(/[gy]/g, ''), UNTIMED)
  if (r.status === 'safe') return null
  return {
    status: r.status === 'vulnerable' ? 'vulnerable' : 'unknown',
    complexity: r.status === 'vulnerable' ? r.complexity.type : null,
    attack: r.status === 'vulnerable' ? r.attack.pattern : null,
  }
}

/** Without a repeat a pattern cannot backtrack super-linearly. */
const repeats = (source: string) => /[*+{]/.test(source)

/** The literals of `files` that recheck finds super-linear (or cannot decide), in file order. */
export async function findSuperLinear(files: readonly string[]): Promise<Finding[]> {
  const literals = files.flatMap(fileRegexLiterals).filter((l) => repeats(l.source))
  const verdicts = await Promise.all(literals.map((l) => recheck(l.source, l.flags)))
  const out: Finding[] = []
  for (const [i, v] of verdicts.entries()) if (v) out.push({ literal: literals[i] as RegexLiteral, ...v })
  return out
}

const key = (file: string, source: string, flags: string) => `${file}\0${source}\0${flags}`

/** Findings no accepted entry covers, and accepted entries that no longer match a finding (stale reviews). */
export function review(
  findings: readonly Finding[],
  accepted: readonly Accepted[],
): { unreviewed: Finding[]; stale: Accepted[] } {
  const reviewed = new Set(accepted.map((a) => key(a.file, a.source, a.flags)))
  const found = new Set(findings.map((f) => key(f.literal.file, f.literal.source, f.literal.flags)))
  return {
    unreviewed: findings.filter((f) => !reviewed.has(key(f.literal.file, f.literal.source, f.literal.flags))),
    stale: accepted.filter((a) => !found.has(key(a.file, a.source, a.flags))),
  }
}

export const ACCEPTED_FILE = path.join(import.meta.dirname, 'accepted.json')
export const SOURCES = ['packages/*/*/src/**/*.{ts,tsx}', 'plugins/*/src/**/*.{ts,tsx}']

export const loadAccepted = (file = ACCEPTED_FILE): Accepted[] =>
  JSON.parse(fs.readFileSync(file, 'utf8')) as Accepted[]

export const describeFinding = (f: Finding): string =>
  `${f.literal.file}:${f.literal.line} /${f.literal.source}/${f.literal.flags} ${f.status}${f.complexity ? ` (${f.complexity})` : ''}${f.attack ? ` attack: ${f.attack}` : ''}`

/** Exit code 1 when a literal under `root` is super-linear and unreviewed, or a review is stale. */
export async function main(
  root: string,
  out: (line: string) => void,
  accepted: readonly Accepted[] = loadAccepted(),
): Promise<number> {
  const files = fs.globSync(SOURCES, { cwd: root }).sort()
  const findings = await findSuperLinear(files.map((f) => path.join(root, f)))
  const { unreviewed, stale } = review(
    findings.map((f) => ({ ...f, literal: { ...f.literal, file: path.relative(root, f.literal.file) } })),
    accepted,
  )
  for (const f of unreviewed) out(`super-linear: ${describeFinding(f)}`)
  for (const a of stale) out(`stale review in tools/redos/accepted.json: ${a.file} /${a.source}/${a.flags}`)
  return unreviewed.length || stale.length ? 1 : 0
}

if (import.meta.main) process.exitCode = await main(process.cwd(), console.log)
