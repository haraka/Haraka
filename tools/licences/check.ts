import fs from 'node:fs'
import { parseArgs } from 'node:util'
import { satisfies } from './spdx.ts'
import { installedPackages, type InstalledPackage } from './tree.ts'
import type { Writer } from '../lib/process.ts'

export interface Exception {
  name: string
  /** the exact licence string reviewed; a licence change voids the exception */
  licence: string
  reason: string
  reviewed: string
}

export interface Policy {
  allow: string[]
  devOnly: string[]
  exceptions: Exception[]
}

export function loadPolicy(policyFile: string, exceptionsFile: string): Policy {
  const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8')) as Omit<Policy, 'exceptions'>
  const exceptions = JSON.parse(fs.readFileSync(exceptionsFile, 'utf8')) as Exception[]
  return { ...policy, exceptions }
}

/** name -> every licence string reviewed for it; committed, so a new package or a changed licence shows in review */
export type LicenceRecord = Record<string, string[]>

export interface Finding {
  kind: 'disallowed' | 'new' | 'changed' | 'stale-record' | 'stale-exception'
  level: 'error' | 'warn'
  package: string
  message: string
}

export function allowedFor(pkg: InstalledPackage, policy: Policy): boolean {
  if (policy.exceptions.some((e) => e.name === pkg.name && e.licence === pkg.licence)) return true
  const ok = new Set([...policy.allow, ...(pkg.dev ? policy.devOnly : [])])
  try {
    return satisfies(pkg.licence, (id) => ok.has(id))
  } catch {
    // only SpdxError reaches here: a malformed expression such as "SEE LICENSE IN LICENSE" allows nothing
    return false
  }
}

export function check(packages: InstalledPackage[], policy: Policy, record: LicenceRecord): Finding[] {
  const findings: Finding[] = []
  for (const pkg of packages) {
    const id = `${pkg.name}@${pkg.version}${pkg.dev ? ' (dev)' : ''}`
    if (!allowedFor(pkg, policy)) {
      findings.push({
        kind: 'disallowed',
        level: 'error',
        package: id,
        message: `licence "${pkg.licence}" is not allowed (${pkg.path})`,
      })
    }
    const seen = record[pkg.name]
    if (!seen) {
      findings.push({
        kind: 'new',
        level: 'error',
        package: id,
        message: 'new package: review it, then run npm run licences:update',
      })
    } else if (!seen.includes(pkg.licence)) {
      findings.push({
        kind: 'changed',
        level: 'error',
        package: id,
        message: `licence changed from ${seen.join(' | ')} to "${pkg.licence}": review it, then run npm run licences:update`,
      })
    }
  }
  const installed = new Set(packages.map((p) => p.name))
  for (const name of Object.keys(record)) {
    if (!installed.has(name))
      findings.push({
        kind: 'stale-record',
        level: 'warn',
        package: name,
        message: 'recorded but not installed (npm run licences:update)',
      })
  }
  for (const e of policy.exceptions) {
    if (!packages.some((p) => p.name === e.name && p.licence === e.licence)) {
      findings.push({
        kind: 'stale-exception',
        level: 'warn',
        package: e.name,
        message: `exception for "${e.licence}" matches nothing installed`,
      })
    }
  }
  return findings
}

export function buildRecord(packages: InstalledPackage[]): LicenceRecord {
  const record: LicenceRecord = {}
  for (const p of packages) record[p.name] = [...new Set([...(record[p.name] ?? []), p.licence])].sort()
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
}

export function main(argv: string[], out: Writer = process.stdout): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string', default: '.' },
      policy: { type: 'string', default: 'licences.policy.json' },
      exceptions: { type: 'string', default: 'licences.exceptions.json' },
      record: { type: 'string', default: 'licences.record.json' },
      update: { type: 'boolean', default: false },
    },
  })
  const policy = loadPolicy(values.policy, values.exceptions)
  const record = fs.existsSync(values.record)
    ? (JSON.parse(fs.readFileSync(values.record, 'utf8')) as LicenceRecord)
    : {}
  const packages = installedPackages(values.root)
  const findings = check(packages, policy, record)
  const disallowed = findings.filter((f) => f.kind === 'disallowed')
  if (values.update && !disallowed.length) {
    fs.writeFileSync(values.record, `${JSON.stringify(buildRecord(packages), null, 2)}\n`)
    out.write(`licences: recorded ${packages.length} packages in ${values.record}\n`)
    return 0
  }
  for (const f of findings) out.write(`${f.level === 'error' ? 'FAIL' : 'warn'} ${f.package}: ${f.message}\n`)
  const errors = findings.filter((f) => f.level === 'error').length
  out.write(`licences: ${packages.length} packages, ${errors} errors\n`)
  return errors ? 1 : 0
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
