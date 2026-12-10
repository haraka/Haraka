import fs from 'node:fs'
import path from 'node:path'
import { compileShaping, mergeLayers, parseRate, parseSpan, type ShapingLayer, SHAPING_VERSION } from '@haraka/outbound'
import { RE2JS } from 're2js'
import type { CliIo } from './cli.ts'
import { CLASSIFY_SYNOPSIS, classifyCommand } from './shaping-classify.ts'
import { usageFor, wantsHelp } from './usage.ts'

const SHAPING_USAGE = `usage: haraka shaping import kumo <shaping.toml>... > config/shaping.yaml
       ${CLASSIFY_SYNOPSIS}
`

/**
 * `haraka shaping import kumo <shaping.toml>...`: KumoMTA's traffic shaping files (its shipped one and the community
 * file) as Haraka shaping rules on stdout. KumoMTA is Apache-2.0; the output keeps its attribution. Only the
 * settings Haraka has are converted; every one left out is listed in the output's header comment.
 */

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

const LIMITS: Readonly<Record<string, string>> = {
  connection_limit: 'max_connections',
  provider_connection_limit: 'max_site_connections',
  max_connection_rate: 'max_connection_rate',
  max_message_rate: 'max_message_rate',
  max_deliveries_per_connection: 'max_deliveries_per_connection',
}

const RATE_KEYS = new Set(['max_connection_rate', 'max_message_rate'])

export interface Converted {
  readonly layer: ShapingLayer
  /** What was left out, and why: one line each. */
  readonly notes: readonly string[]
}

/** `5`, `"5"`, `"local:5"` (KumoMTA's per-node limit, which Haraka's limits always are). */
function count(v: unknown): number | null {
  const m = /^(?:local:)?(\d+)$/.exec(String(v).trim())
  return m ? Number(m[1]) : null
}

function limit(key: string, v: unknown): unknown {
  if (RATE_KEYS.has(key)) {
    parseRate(String(v))
    return String(v)
  }
  const n = count(v)
  if (n === null || n < 1) throw new Error(`not a count: ${JSON.stringify(v)}`)
  return n
}

function limits(entry: Obj, where: string, notes: string[], skip: readonly string[]): Obj {
  const out: Obj = {}
  const ignored: string[] = []
  for (const [k, v] of Object.entries(entry)) {
    if (skip.includes(k)) continue
    const ours = LIMITS[k]
    if (!ours) {
      ignored.push(k)
      continue
    }
    try {
      out[ours] = limit(ours, v)
    } catch (err) {
      notes.push(`${where}: ${k} = ${JSON.stringify(v)} left out: ${(err as Error).message}`)
    }
  }
  if (ignored.length) notes.push(`${where}: no Haraka setting for ${ignored.join(', ')}`)
  return out
}

/** `{Threshold="5/hr"}` → 5 within an hour; `Immediate` (KumoMTA's default) → the first match. */
function trigger(v: unknown): { threshold: number; window: string } {
  if (v === undefined || v === 'Immediate') return { threshold: 1, window: '1h' }
  const t = isObj(v) ? v.Threshold : undefined
  if (typeof t !== 'string') throw new Error(`unknown trigger ${JSON.stringify(v)}`)
  const r = parseRate(t)
  return { threshold: r.count, window: `${r.perMs}ms` }
}

function action(v: unknown): Obj {
  if (v === 'Suspend') return { action: 'suspend' }
  const sets = (Array.isArray(v) ? v : [v]).map((a) => (isObj(a) && isObj(a.SetConfig) ? a.SetConfig : null))
  if (sets.length === 0 || sets.includes(null)) throw new Error(`no Haraka action for ${JSON.stringify(v)}`)
  const set: Obj = {}
  for (const s of sets as Obj[]) {
    const ours = LIMITS[String(s.name)]
    if (!ours) throw new Error(`no Haraka setting for SetConfig ${String(s.name)}`)
    set[ours] = limit(ours, s.value)
  }
  return { action: 'throttle', ...set }
}

function automation(rules: unknown, where: string, notes: string[]): Obj[] {
  const out: Obj[] = []
  for (const [i, r] of (Array.isArray(rules) ? rules : []).entries()) {
    const at = `${where} automation ${i}`
    try {
      if (!isObj(r)) throw new Error('not a table')
      const match = (Array.isArray(r.regex) ? r.regex : [r.regex]).map(String)
      for (const re of match) {
        try {
          RE2JS.compile(re)
        } catch (err) {
          throw new Error(`regex ${JSON.stringify(re)} is not re2 syntax (${(err as Error).message})`)
        }
      }
      if (r.duration === undefined) throw new Error('no duration')
      parseSpan(String(r.duration))
      out.push({ match, ...trigger(r.trigger), ...action(r.action), duration: String(r.duration) })
    } catch (err) {
      notes.push(`${at} left out: ${(err as Error).message}`)
    }
  }
  return out
}

function entry(e: Obj, where: string, notes: string[], skip: readonly string[]): Obj {
  const out: Obj = limits(e, where, notes, ['sources', 'automation', 'replace_base', ...skip])
  if (e.replace_base === true) out.replace_base = true
  if (isObj(e.sources)) {
    out.sources = Object.fromEntries(
      Object.entries(e.sources).map(([name, s]) => [
        name,
        limits(isObj(s) ? s : {}, `${where} source ${name}`, notes, []),
      ]),
    )
  }
  const rules = automation(e.automation, where, notes)
  if (rules.length) out.automation = rules
  return out
}

/** One KumoMTA shaping document as one Haraka rules layer. */
export function convertKumo(doc: Obj, notes: string[] = []): Converted {
  const sites: Obj = {}
  const domains: Obj = {}
  let dflt: Obj = {}
  for (const [key, value] of Object.entries(doc)) {
    if (!isObj(value)) {
      notes.push(`${key}: not a table`)
      continue
    }
    if (key === 'default') dflt = entry(value, 'default', notes, [])
    else if (key === 'provider') {
      for (const [name, p] of Object.entries(value)) {
        if (!isObj(p)) continue
        const where = `provider ${name}`
        const suffixes: string[] = []
        for (const m of Array.isArray(p.match) ? p.match : []) {
          if (isObj(m) && typeof m.MXSuffix === 'string') suffixes.push(m.MXSuffix)
          else notes.push(`${where}: match ${JSON.stringify(m)} left out: only MXSuffix converts`)
        }
        const site = entry(p, where, notes, ['match'])
        if (suffixes.length) site.mx_suffix = suffixes
        else if (!isObj(p.match)) notes.push(`${where}: no MX match here; it only extends a provider defined elsewhere`)
        sites[name.replace(/[^a-z0-9_.-]/gi, '_')] = site
      }
    } else if (/kumomta/i.test(key)) notes.push(`${key}: KumoMTA's own internal queue, left out`)
    else {
      const d = entry(value, key, notes, ['mx_rollup'])
      if (value.mx_rollup === false) d.mx_rollup = false
      domains[key] = d
    }
  }
  return {
    layer: {
      version: SHAPING_VERSION,
      ...(Object.keys(dflt).length && { default: dflt }),
      ...(Object.keys(sites).length && { sites }),
      ...(Object.keys(domains).length && { domains }),
    },
    notes,
  }
}

const header = (files: readonly string[], notes: readonly string[], today: string) =>
  [
    `# Haraka shaping rules converted by \`haraka shaping import kumo\` on ${today} from:`,
    ...files.map((f) => `#   ${f}`),
    '#',
    '# The source data is from KumoMTA (https://github.com/KumoCorp/kumomta), Copyright KumoCorp and its',
    '# contributors, licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).',
    '# This conversion is a derivative of that data and keeps that licence and this notice.',
    ...(notes.length ? ['#', '# Not converted:', ...notes.map((n) => `#   - ${n}`)] : []),
    '',
  ].join('\n')

/** The converted files merged in order, with the attribution header; throws when the result is not valid. */
export async function importKumo(files: readonly string[], today = new Date().toISOString().slice(0, 10)) {
  // smol-toml and yaml are needed by this command only
  const { parse } = await import('smol-toml')
  const { stringify } = await import('yaml')
  const notes: string[] = []
  const layers = files.map((f) => convertKumo(parse(fs.readFileSync(f, 'utf8')) as Obj, notes).layer)
  const merged = mergeLayers(layers)
  compileShaping([merged])
  return `${header(
    files.map((f) => path.basename(f)),
    notes,
    today,
  )}${stringify(merged, { lineWidth: 0 })}`
}

/** `haraka shaping import kumo <file>...`, `haraka shaping classify …` */
export async function shapingCommand(args: readonly string[], io: CliIo): Promise<number> {
  if (wantsHelp(args)) {
    io.out(usageFor(io, SHAPING_USAGE))
    return 0
  }
  if (args[0] === 'classify') return classifyCommand(args.slice(1), io)
  const [verb, format, ...files] = args
  if (verb !== 'import' || format !== 'kumo' || files.length === 0) {
    io.err(usageFor(io, SHAPING_USAGE))
    return 2
  }
  try {
    io.out(await importKumo(files))
    return 0
  } catch (err) {
    io.err(`haraka shaping import: ${(err as Error).message}\n`)
    return 1
  }
}
