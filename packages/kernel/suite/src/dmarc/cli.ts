import fs from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { type AuthCliIo, withDirectory } from '../auth/cli.ts'
import { parseDmarcReportMail } from './parse.ts'
import { createDmarcStore, type Summary } from './store.ts'

export const DMARC_USAGE = `usage: haraka dmarc [-c <dir>] <command>
  import <file>...                read saved report mails (.eml) into the database; a report is kept for the domain that
                                  has dmarc-reports on and is, or is the parent of, the report's policy domain
  summary <domain> [--days 30]    messages, pass rate, the ten busiest sources, the reporters

The domains with reports on: haraka auth domain set <name> --dmarc-reports on. dmarc_reports.ini enabled switches the
intake of arriving mail; import and summary work without it.`

const TOP_SOURCES = 10

const parse = (argv: readonly string[]) =>
  parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: { config: { type: 'string', short: 'c', default: '.' }, days: { type: 'string', default: '30' } },
  })

const percent = (s: Summary) => (s.alignedPercent === null ? 'no result' : `${s.alignedPercent}%`)

/** `haraka dmarc import|summary`: the report data in the directory auth.ini names. */
export async function runDmarcCli(argv: readonly string[], io: AuthCliIo): Promise<number> {
  const usage = DMARC_USAGE.replace(/^usage: haraka/, `usage: ${io.command ?? 'haraka'}`)
  if (argv.includes('-h') || argv.includes('--help')) {
    io.out(`${usage}\n`)
    return 0
  }
  let args: ReturnType<typeof parse>
  try {
    args = parse(argv)
  } catch (err) {
    io.err(`${(err as Error).message}\n${usage}\n`)
    return 2
  }
  const { values, positionals } = args
  const [sub, ...rest] = positionals
  const days = Number(values.days)
  if (!((sub === 'import' && rest.length > 0) || (sub === 'summary' && rest.length === 1)) || !(days >= 1)) {
    io.err(`${usage}\n`)
    return 2
  }
  return withDirectory(values.config, io, async ({ directory, db }) => {
    // an LDAP-only directory keeps no SQL database; the CLI tests open SQLite ones only
    /* node:coverage ignore next 4 */
    if (!db) {
      io.err(`${directory.name}: reports are kept in an SQL directory\n`)
      return 1
    }
    const store = createDmarcStore(db)
    if (sub === 'summary') {
      const domain = (rest[0] as string).toLowerCase()
      const s = await store.summary(domain, days)
      io.out(`${domain}, last ${days} days: ${s.reports} reports, ${s.messages} messages, ${percent(s)} aligned\n`)
      io.out(
        `  aligned ${s.aligned}, failing ${s.failing}, unknown ${s.unknown}; none ${s.dispositions.none}, quarantine ${s.dispositions.quarantine}, reject ${s.dispositions.reject}\n`,
      )
      for (const r of await store.sources(domain, days, TOP_SOURCES))
        io.out(`  ${r.ip}\t${r.messages}\taligned ${r.aligned}\tfailing ${r.failing}\t${r.headerFrom.join(',')}\n`)
      for (const r of s.reporters) io.out(`  reporter ${r.org}\t${r.reports} reports\t${r.messages} messages\n`)
      return 0
    }
    const domains = (await directory.admin?.listDomains({}))?.filter((d) => d.kind === 'local' && d.dmarcReports) ?? []
    const totals = { stored: 0, duplicate: 0, failed: 0 }
    for (const file of rest) {
      const parsed = await parseDmarcReportMail(await fs.readFile(file))
      if (!parsed.ok) {
        totals.failed++
        io.out(`${file}: not read: ${parsed.reason}: ${parsed.detail}\n`)
        continue
      }
      const { report, records } = parsed
      const owner = domains
        .filter((d) => report.domain === d.name || report.domain.endsWith(`.${d.name}`))
        .sort((a, b) => b.name.length - a.name.length)[0]
      if (!owner) {
        totals.failed++
        io.out(`${file}: no domain with dmarc-reports on is, or is the parent of, ${report.domain}\n`)
        continue
      }
      const result = await store.add(report, records, {
        authenticated: false,
        receivedAt: Date.now(),
        filedMessageId: null,
      })
      totals[result]++
      io.out(`${file}: ${result} ${report.org} ${report.reportId} for ${report.domain}, ${records.length} records\n`)
    }
    io.out(`${totals.stored} stored, ${totals.duplicate} duplicate, ${totals.failed} not stored\n`)
    return totals.failed ? 1 : 0
  })
}
