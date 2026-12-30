import type { JSX } from 'preact'
import { useEffect } from 'preact/hooks'
import { formatTime } from '../../src/admin-ui/format.ts'
import { adminDns } from '../../src/admin-ui/dns.i18n.ts'
import { onboard } from '../../src/admin-ui/onboard.i18n.ts'
import {
  type CheckStatus,
  type DnsHost,
  type DnsRecord,
  type DoctorReport,
  type SourceView,
  onboardText,
  recordLabel,
  zoneFile,
} from '../../src/admin-ui/onboard.ts'
import { failureReason, severityOf } from '../../src/admin-ui/dns-status.ts'
import { reportCounts } from '../../src/admin-ui/wizard.ts'
import { saveFile } from '../shared/save-file.ts'
import { Trans, useT } from './i18n.tsx'
import { Badge, CopyButton, Table } from './widgets.tsx'

export function DnsHostNote({ host, domain }: { host: DnsHost; domain: string }): JSX.Element {
  if (host.zone === null)
    return (
      <p class="dns-host" data-dns-host="none">
        <Trans ns={adminDns} k="host.none" slots={{ domain: <strong class="mono">{domain}</strong> }} />
      </p>
    )
  const zone = <strong class="mono">{host.zone}</strong>
  return (
    <p class="dns-host" data-dns-host={host.provider?.id ?? 'unknown'}>
      {host.provider ? (
        <Trans ns={adminDns} k="host.known" slots={{ provider: <strong>{host.provider.name}</strong>, zone }} />
      ) : (
        <Trans
          ns={adminDns}
          k="host.unknown"
          values={{ servers: host.nameservers.join(', ') || host.primary || '' }}
          slots={{ zone }}
        />
      )}
    </p>
  )
}

function download(records: readonly DnsRecord[]): void {
  saveFile(new Blob([`${zoneFile(records)}\n`], { type: 'text/dns' }), `${records[0]?.name ?? 'records'}.zone`)
}

export function RecordsTable({ records }: { records: readonly DnsRecord[] }): JSX.Element {
  const t = useT(adminDns)
  const o = useT(onboard)
  const required = records.filter((r) => r.required).length
  const optional = records.length - required
  return (
    <>
      <div class="records-bar">
        <div class="records-summary">
          <Badge kind="muted">{t('records.required', { count: required })}</Badge>
          {optional > 0 ? <Badge kind="muted">{t('records.optional', { count: optional })}</Badge> : null}
          <span class="muted">{t('records.hint')}</span>
        </div>
        <span class="buttons">
          <CopyButton text={zoneFile(records)} label={t('records.copyAll')} />
          <button type="button" class="ghost small" onClick={() => download(records)}>
            {t('records.download')}
          </button>
        </span>
      </div>
      <Table label={t('records.table')}>
        <thead>
          <tr>
            <th scope="col">{t('col.record')}</th>
            <th scope="col">{t('col.type')}</th>
            <th scope="col">{t('col.name')}</th>
            <th scope="col">{t('col.value')}</th>
            <th scope="col" class="num">
              {t('col.ttl')}
            </th>
          </tr>
        </thead>
        <tbody>
          {records.map((r) => (
            <tr key={r.id} data-record={r.id}>
              <th scope="row">
                <div class="record-title">
                  <span>{recordLabel(r.id)}</span>
                  {r.required ? null : <Badge kind="muted">{t('optional')}</Badge>}
                </div>
                <div class="muted small-text">{onboardText(r.purposeText, r.purpose, o)}</div>
              </th>
              <td>
                <span class="badge badge-muted mono">{r.type}</span>
              </td>
              <td>
                <div class="dns-val">
                  <code class="mono break">{r.name}</code>
                  <CopyButton text={r.name} label={t('copy.name', { record: recordLabel(r.id) })} />
                </div>
              </td>
              <td class="value">
                <div class="dns-val">
                  <code class="mono break">{r.value}</code>
                  <CopyButton text={r.value} label={t('copy.value', { record: recordLabel(r.id) })} />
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

const STATUS = {
  ok: { label: 'status.ok', count: 'count.ok' },
  missing: { label: 'status.missing', count: 'count.missing' },
  wrong: { label: 'status.wrong', count: 'count.wrong' },
  warn: { label: 'status.warn', count: 'count.warn' },
  unknown: { label: 'status.unknown', count: 'count.unknown' },
  error: { label: 'status.error', count: 'count.error' },
} as const satisfies Readonly<Record<CheckStatus, { label: string; count: string }>>

/** What each source saw of a record: the zone's name servers and every resolver asked. */
function Sources({ views }: { views: readonly SourceView[] }): JSX.Element {
  const t = useT(adminDns)
  const o = useT(onboard)
  const who = (v: SourceView) =>
    v.kind === 'authority'
      ? t('source.authority', { zone: v.name })
      : v.local
        ? v.name
          ? t('source.local', { name: v.name })
          : t('source.localSystem')
        : v.name
          ? t('source.resolver', { name: v.name })
          : t('source.system')
  const what = (v: SourceView) => {
    switch (v.sight) {
      case 'seen':
        return v.memory
          ? t('sight.remembered', { by: v.memory.by || t('source.system'), time: formatTime(v.memory.at) })
          : t('sight.seen')
      case 'missing':
        return v.cachedFor ? t('sight.missingCached', { count: Math.ceil(v.cachedFor / 60) }) : t('sight.missing')
      case 'wrong':
        return t('sight.wrong', { found: v.found.join(', ') })
      case 'unknown':
        return t('sight.unknown', {
          lookup: v.failure?.lookup ?? '',
          reason: v.failure ? onboardText(failureReason(v.failure), v.failure.message, o) : '',
        })
    }
  }
  return (
    <ul class="dns-sources small-text" aria-label={t('sources.label')}>
      {views.map((v) => (
        <li
          key={`${v.kind}:${v.name}`}
          data-source={v.kind === 'authority' ? 'authority' : v.name || 'system'}
          data-sight={v.sight}
        >
          <Trans ns={adminDns} k="source.line" slots={{ who: <strong>{who(v)}</strong> }} values={{ what: what(v) }} />
        </li>
      ))}
    </ul>
  )
}

/** `highlight`: the check a warning linked to, marked and scrolled into view. */
export function DoctorTable({
  report,
  highlight = null,
}: {
  report: DoctorReport
  highlight?: string | null
}): JSX.Element {
  const t = useT(adminDns)
  const o = useT(onboard)
  const counts = reportCounts(report)
  const red = report.checks.some((c) => c.required && severityOf(c) === 'error')
  const propagating = report.checks.filter((c) => c.propagation).length
  useEffect(() => {
    if (highlight)
      document.querySelector(`tr[data-check="${CSS.escape(highlight)}"]`)?.scrollIntoView({ block: 'center' })
  }, [highlight])
  return (
    <>
      <div role="status" class={`doctor-summary ${report.ok ? 'doctor-ok' : 'doctor-err'}`}>
        <Badge kind={report.ok ? 'ok' : red ? 'error' : 'pending'}>
          {report.ok ? t('doctor.ok') : red ? t('doctor.attention') : t('doctor.unknown')}
        </Badge>
        <span class="tnum doctor-counts">
          {Object.entries(counts)
            .map(([k, count]) => t(STATUS[k as CheckStatus].count, { count }))
            .join(' · ')}
        </span>
        {propagating > 0 ? (
          <span class="muted tnum doctor-propagating">{t('doctor.propagating', { count: propagating })}</span>
        ) : null}
        <span class="muted tnum doctor-time">{t('doctor.checked', { time: formatTime(report.checkedAt) })}</span>
      </div>
      <Table label={t('doctor.title')}>
        <thead>
          <tr>
            <th scope="col">{t('col.check')}</th>
            <th scope="col">{t('col.status')}</th>
            <th scope="col">{t('col.found')}</th>
            <th scope="col">{t('col.todo')}</th>
          </tr>
        </thead>
        <tbody>
          {report.checks.map((c) => (
            <tr
              key={c.id}
              data-check={c.id}
              data-status={c.status}
              data-visible={c.visible === undefined ? undefined : String(c.visible)}
              class={c.id === highlight ? 'highlight' : undefined}
              aria-current={c.id === highlight ? 'true' : undefined}
            >
              <th scope="row">
                <span class="record-title">
                  <span>{recordLabel(c.id)}</span>
                  {c.required ? null : <Badge kind="muted">{t('optional')}</Badge>}
                </span>
              </th>
              <td>
                <Badge kind={c.status}>{t(STATUS[c.status].label)}</Badge>
                {c.propagation ? (
                  <span data-chip="propagating">
                    {' '}
                    <Badge kind="muted">{t('propagation.chip')}</Badge>
                  </span>
                ) : null}
              </td>
              <td class="break">
                <span class="mono">{c.found.join(', ') || '—'}</span>
                {c.sources && c.propagation ? (
                  <details class="dns-propagation" data-propagation={c.propagation.minutes}>
                    <summary class="muted small-text">
                      {t('propagation.note', { count: c.propagation.minutes })}
                    </summary>
                    <Sources views={c.sources} />
                  </details>
                ) : c.sources ? (
                  <Sources views={c.sources} />
                ) : null}
              </td>
              <td class="break">
                {onboardText(c.text, c.message, o)}
                {c.fix && c.status !== 'ok' ? (
                  <div class="dns-val">
                    <code class="mono break">{c.fix}</code>
                    <CopyButton text={c.fix} label={t('copy.fix', { record: recordLabel(c.id) })} />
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
