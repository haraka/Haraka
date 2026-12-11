import type { JSX } from 'preact'
import { useEffect } from 'preact/hooks'
import { formatTime } from '../../src/admin-ui/format.ts'
import { type DnsHost, type DnsRecord, type DoctorReport, recordLabel, zoneFile } from '../../src/admin-ui/onboard.ts'
import { severityOf } from '../../src/admin-ui/dns-status.ts'
import { reportCounts } from '../../src/admin-ui/wizard.ts'
import { Badge, CopyButton, Table } from './widgets.tsx'

export function DnsHostNote({ host, domain }: { host: DnsHost; domain: string }): JSX.Element {
  if (host.zone === null)
    return (
      <p class="dns-host" data-dns-host="none">
        No DNS zone answers for <strong class="mono">{domain}</strong>: check that the domain is registered and has name
        servers.
      </p>
    )
  return (
    <p class="dns-host" data-dns-host={host.provider?.id ?? 'unknown'}>
      {host.provider ? (
        <>
          Your DNS is hosted at <strong>{host.provider.name}</strong>
        </>
      ) : (
        <>Your DNS host is not one we know</>
      )}{' '}
      (zone <strong class="mono">{host.zone}</strong>
      {host.provider ? null : <>, name servers {host.nameservers.join(', ') || host.primary}</>}).
    </p>
  )
}

function download(records: readonly DnsRecord[]): void {
  const url = URL.createObjectURL(new Blob([`${zoneFile(records)}\n`], { type: 'text/dns' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `${records[0]?.name ?? 'records'}.zone`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function RecordsTable({ records }: { records: readonly DnsRecord[] }): JSX.Element {
  const required = records.filter((r) => r.required).length
  const optional = records.length - required
  return (
    <>
      <div class="records-bar">
        <div class="records-summary">
          <Badge kind="muted">{`${required} required`}</Badge>
          {optional > 0 ? <Badge kind="muted">{`${optional} optional`}</Badge> : null}
          <span class="muted">Copy all records in zone-file form, or each value below.</span>
        </div>
        <span class="buttons">
          <CopyButton text={zoneFile(records)} label="all records as a zone file" />
          <button type="button" class="ghost small" onClick={() => download(records)}>
            Download zone file
          </button>
        </span>
      </div>
      <Table label="DNS records to publish">
        <thead>
          <tr>
            <th scope="col">Record</th>
            <th scope="col">Type</th>
            <th scope="col">Name</th>
            <th scope="col">Value</th>
            <th scope="col" class="num">
              TTL
            </th>
          </tr>
        </thead>
        <tbody>
          {records.map((r) => (
            <tr key={r.id} data-record={r.id}>
              <th scope="row">
                <div class="record-title">
                  <span>{recordLabel(r.id)}</span>
                  {r.required ? null : <Badge kind="muted">optional</Badge>}
                </div>
                <div class="muted small-text">{r.purpose}</div>
              </th>
              <td>
                <span class="badge badge-muted mono">{r.type}</span>
              </td>
              <td>
                <div class="dns-val">
                  <code class="mono break">{r.name}</code>
                  <CopyButton text={r.name} label={`${recordLabel(r.id)} name`} />
                </div>
              </td>
              <td class="value">
                <div class="dns-val">
                  <code class="mono break">{r.value}</code>
                  <CopyButton text={r.value} label={`${recordLabel(r.id)} value`} />
                </div>
              </td>
              <td class="num mono">{r.ttl}</td>
            </tr>
          ))}
        </tbody>
      </Table>
    </>
  )
}

const STATUS: Readonly<Record<string, string>> = {
  ok: 'OK',
  pending: 'Published, not yet visible',
  missing: 'Missing',
  wrong: 'Wrong',
  warn: 'Warning',
  error: 'Lookup failed',
}

/** `highlight`: the check a warning linked to, marked and scrolled into view. */
export function DoctorTable({
  report,
  highlight = null,
}: {
  report: DoctorReport
  highlight?: string | null
}): JSX.Element {
  const counts = reportCounts(report)
  const waiting = !report.checks.some((c) => c.required && severityOf(c) === 'error')
  useEffect(() => {
    if (highlight)
      document.querySelector(`tr[data-check="${CSS.escape(highlight)}"]`)?.scrollIntoView({ block: 'center' })
  }, [highlight])
  return (
    <>
      <div role="status" class={`doctor-summary ${report.ok ? 'doctor-ok' : 'doctor-err'}`}>
        <Badge kind={report.ok ? 'ok' : waiting ? 'pending' : 'error'}>
          {report.ok ? 'All required records are right' : waiting ? 'Waiting for DNS caches' : 'Needs attention'}
        </Badge>
        <span class="tnum doctor-counts">
          {Object.entries(counts)
            .map(([k, v]) => `${v} ${(STATUS[k] ?? k).toLowerCase()}`)
            .join(' · ')}
        </span>
        <span class="muted tnum doctor-time">checked {formatTime(report.checkedAt)}</span>
      </div>
      <Table label="DNS check">
        <thead>
          <tr>
            <th scope="col">Check</th>
            <th scope="col">Status</th>
            <th scope="col">Found</th>
            <th scope="col">What to do</th>
          </tr>
        </thead>
        <tbody>
          {report.checks.map((c) => (
            <tr
              key={c.id}
              data-check={c.id}
              data-status={c.status}
              class={c.id === highlight ? 'highlight' : undefined}
              aria-current={c.id === highlight ? 'true' : undefined}
            >
              <th scope="row">
                <span class="record-title">
                  <span>{recordLabel(c.id)}</span>
                  {c.required ? null : <Badge kind="muted">optional</Badge>}
                </span>
              </th>
              <td>
                <Badge kind={c.status}>{STATUS[c.status] ?? c.status}</Badge>
              </td>
              <td class="mono break">{c.found.join(', ') || '—'}</td>
              <td class="break">
                {c.message}
                {c.fix && c.status !== 'ok' ? (
                  <div class="dns-val">
                    <code class="mono break">{c.fix}</code>
                    <CopyButton text={c.fix} label={`${recordLabel(c.id)} fix`} />
                  </div>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
    </>
  )
}
