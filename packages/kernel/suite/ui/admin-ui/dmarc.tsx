import { currentLocale, formatNumber } from 'haraka/i18n'
import { canonicalDomain, displayDomain } from 'haraka/idna'
import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import type { Domain } from '../../src/admin-ui/directory.ts'
import {
  alertText,
  type ChartDay,
  chartDays,
  type DmarcReport,
  type DmarcReportListing,
  type DmarcSource,
  type DmarcSummary,
  knownShare,
  listSources,
  PERIODS,
  type Period,
  periodText,
  ruaAddresses,
  type SourceSort,
} from '../../src/admin-ui/dmarc.ts'
import { adminDmarc } from '../../src/admin-ui/dmarc.i18n.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { adminDomains } from './domains.i18n.ts'
import { useAction, useApp, useLoad, usePaged } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Badge, Breadcrumb, Card, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const count = (v: number): string => formatNumber(currentLocale(), v)
const percent = (v: number | null): string =>
  v === null ? '—' : formatNumber(currentLocale(), v / 100, { style: 'percent', maximumFractionDigits: 1 })

/** The domain page's switch for reading the domain's aggregate DMARC reports, and the way to the reports. */
export function DmarcCard({ domain, onSaved }: { domain: Domain; onSaved: () => void }): JSX.Element {
  const t = useT(adminDmarc)
  const domains = useT(adminDomains)
  const { session, notify } = useApp()
  const action = useAction()
  const server = useLoad(() => session.dmarc.enabled(), [])
  const [on, setOn] = useState(domain.dmarcReports === true)
  const save = (e: Event) => {
    e.preventDefault()
    void action.run(async () => {
      await session.directory.putDomain({ ...domain, dmarcReports: on ? true : undefined })
      notify(t('switch.saved', { domain: domain.name }))
      onSaved()
    })
  }
  return (
    <Card id="card-dmarc" title={t('card.title')}>
      <ErrorText error={action.error ?? server.error} />
      {server.data === null ? (
        <p class="muted">{t('unavailable')}</p>
      ) : (
        <form class="form" onSubmit={save}>
          <label class="check">
            <input type="checkbox" name="dmarcReports" checked={on} onChange={(e) => setOn(e.currentTarget.checked)} />{' '}
            {t('switch.label')}
          </label>
          {server.data === false ? <p class="muted">{t('serverOff.detail')}</p> : null}
          <button class="primary" type="submit" disabled={action.busy}>
            {domains('save')}
          </button>
        </form>
      )}
      <p class="card-foot">
        <a class="card-link" href={formatRoute({ view: 'domains', id: domain.name, sub: 'dmarc' })}>
          {t('card.open')}
        </a>
      </p>
    </Card>
  )
}

const CHART = { width: 480, height: 170, left: 36, top: 8, bottom: 22 } as const

/** Stacked bars of the messages per day (aligned at the bottom, failing on top). The table beside it is the text form. */
function DayChart({ days }: { days: readonly ChartDay[] }): JSX.Element {
  const t = useT(adminDmarc)
  const plotW = CHART.width - CHART.left
  const plotH = CHART.height - CHART.top - CHART.bottom
  const peak = Math.max(1, ...days.map((d) => d.aligned + d.failing + d.unknown))
  const step = plotW / days.length
  const bar = Math.max(1, step * 0.72)
  const y = (v: number) => (v / peak) * plotH
  const base = CHART.top + plotH
  const label = (d: ChartDay) =>
    t('chart.bar', { day: d.day, aligned: d.aligned, failing: d.failing, unknown: d.unknown })
  return (
    <>
      <svg
        class="dmarc-chart"
        viewBox={`0 0 ${CHART.width} ${CHART.height}`}
        role="img"
        aria-label={t('chart.title')}
        aria-description={t('chart.desc')}
      >
        <defs>
          <pattern id="dmarc-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="5" height="5" class="bar-failing" />
            <rect width="2" height="5" class="bar-hatch" />
          </pattern>
        </defs>
        <line class="chart-axis" x1={CHART.left} x2={CHART.width} y1={base} y2={base} />
        <text class="chart-label" x={CHART.left - 4} y={base} text-anchor="end">
          0
        </text>
        <text class="chart-label" x={CHART.left - 4} y={CHART.top + 8} text-anchor="end">
          {count(peak)}
        </text>
        <text class="chart-label" x={CHART.left} y={CHART.height - 6}>
          {days[0]?.day.slice(5)}
        </text>
        <text class="chart-label" x={CHART.width} y={CHART.height - 6} text-anchor="end">
          {days.at(-1)?.day.slice(5)}
        </text>
        {days.map((d, i) => {
          const x = CHART.left + i * step + (step - bar) / 2
          const aligned = y(d.aligned)
          const unknown = y(d.unknown)
          const failing = y(d.failing)
          return (
            <g key={d.day} data-day={d.day}>
              <title>{label(d)}</title>
              <rect class="bar-aligned" x={x} y={base - aligned} width={bar} height={aligned} />
              <rect class="bar-unknown" x={x} y={base - aligned - unknown} width={bar} height={unknown} />
              <rect
                class="bar-failing-hatch"
                x={x}
                y={base - aligned - unknown - failing}
                width={bar}
                height={failing}
              />
            </g>
          )
        })}
      </svg>
      <ul class="dmarc-legend">
        <li>
          <span class="swatch bar-aligned" aria-hidden="true" />
          {t('legend.aligned')}
        </li>
        <li>
          <span class="swatch bar-failing-hatch" aria-hidden="true" />
          {t('legend.failing')}
        </li>
        <li>
          <span class="swatch bar-unknown" aria-hidden="true" />
          {t('legend.unknown')}
        </li>
      </ul>
      <details class="dmarc-days">
        <summary class="dmarc-summary">{t('chart.table')}</summary>
        <Table label={t('chart.tableLabel')}>
          <thead>
            <tr>
              <th scope="col">{t('col.day')}</th>
              <th scope="col" class="num">
                {t('legend.aligned')}
              </th>
              <th scope="col" class="num">
                {t('legend.failing')}
              </th>
              <th scope="col" class="num">
                {t('legend.unknown')}
              </th>
            </tr>
          </thead>
          <tbody>
            {days.map((d) => (
              <tr key={d.day}>
                <th scope="row" class="mono">
                  {d.day}
                </th>
                <td class="num">{count(d.aligned)}</td>
                <td class="num">{count(d.failing)}</td>
                <td class="num">{count(d.unknown)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </details>
    </>
  )
}

/** The open alerts of the domain, each with the way to acknowledge it. */
function Alerts({ domain }: { domain: string }): JSX.Element {
  const t = useT(adminDmarc)
  const { session, reloadStatus } = useApp()
  const alerts = useLoad(() => session.dmarc.alerts(domain), [domain])
  const ack = useAction()
  return (
    <Card id="card-dmarc-alerts" title={t('alerts.title')}>
      <ErrorText error={alerts.error ?? ack.error} />
      {alerts.data === undefined ? (
        alerts.error ? null : (
          <Loading message={t('loading')} />
        )
      ) : alerts.data.length === 0 ? (
        <p class="muted">{t('alerts.none')}</p>
      ) : (
        <ul class="dmarc-alerts" aria-label={t('alerts.list')}>
          {alerts.data.map((a) => {
            const text = alertText(a)
            return (
              <li key={a.id} class="dmarc-alert" data-alert={a.kind}>
                <Badge kind={a.severity === 'warn' ? 'warn' : 'muted'}>
                  {a.severity === 'warn' ? t('alert.warn') : t('alert.info')}
                </Badge>
                <span class="alert-text">{text}</span>
                <span class="alert-meta muted">{t('alert.opened', { time: formatTime(a.openedAt) })}</span>
                {a.ackedAt === null ? (
                  <button
                    type="button"
                    class="small alert-ack"
                    disabled={ack.busy}
                    aria-label={t('alert.ack.for', { alert: text })}
                    onClick={() =>
                      ack.run(async () => {
                        await session.dmarc.ackAlert(domain, a.id)
                        alerts.reload()
                        reloadStatus()
                      })
                    }
                  >
                    {t('alert.ack')}
                  </button>
                ) : (
                  <span class="alert-meta muted">{t('alert.acked', { time: formatTime(a.ackedAt) })}</span>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}

function Tiles({ summary }: { summary: DmarcSummary }): JSX.Element {
  const t = useT(adminDmarc)
  const known = summary.aligned + summary.failing
  const { dispositions: d } = summary
  return (
    <section class="kpi-strip" aria-label={t('tiles.label')}>
      <div class="kpi" data-kpi="messages">
        <div class="kpi-label">{t('tile.messages')}</div>
        <div class="kpi-value num-inline">{count(summary.messages)}</div>
        <div class="kpi-meta">{t('tile.messages.meta', { count: summary.reports })}</div>
      </div>
      <div class="kpi" data-kpi="aligned">
        <div class="kpi-label">{t('tile.aligned')}</div>
        <div class="kpi-value num-inline">{percent(summary.alignedPercent)}</div>
        <div class="kpi-meta">{t('tile.aligned.meta', { aligned: count(summary.aligned), known: count(known) })}</div>
      </div>
      <div class="kpi" data-kpi="dkim">
        <div class="kpi-label">{t('tile.dkim')}</div>
        <div class="kpi-value num-inline">{percent(knownShare(summary.dkimAligned, summary))}</div>
        <div class="kpi-meta">{t('tile.share.meta')}</div>
      </div>
      <div class="kpi" data-kpi="spf">
        <div class="kpi-label">{t('tile.spf')}</div>
        <div class="kpi-value num-inline">{percent(knownShare(summary.spfAligned, summary))}</div>
        <div class="kpi-meta">{t('tile.share.meta')}</div>
      </div>
      <div class="kpi" data-kpi="dispositions">
        <div class="kpi-label">{t('tile.dispositions')}</div>
        <dl class="kpi-list">
          <dt class="kpi-term">{t('disposition.none')}</dt>
          <dd class="kpi-count">{count(d.none)}</dd>
          <dt class="kpi-term">{t('disposition.quarantine')}</dt>
          <dd class="kpi-count">{count(d.quarantine)}</dd>
          <dt class="kpi-term">{t('disposition.reject')}</dt>
          <dd class="kpi-count">{count(d.reject)}</dd>
          {d.unknown > 0 ? (
            <>
              <dt class="kpi-term">{t('disposition.unknown')}</dt>
              <dd class="kpi-count">{count(d.unknown)}</dd>
            </>
          ) : null}
        </dl>
      </div>
    </section>
  )
}

const SOURCE_LIMIT = 100

function Sources({ items }: { items: readonly DmarcSource[] }): JSX.Element {
  const t = useT(adminDmarc)
  const [sort, setSort] = useState<SourceSort>('messages')
  const [failingOnly, setFailingOnly] = useState(false)
  const shown = listSources(items, sort, failingOnly)
  const sortable = (key: SourceSort, label: string, num = true): JSX.Element => (
    <th scope="col" class={num ? 'num' : undefined} aria-sort={sort === key ? 'descending' : undefined}>
      <button
        type="button"
        class="ghost small sort"
        aria-pressed={sort === key}
        aria-label={t('sort.by', { column: label })}
        onClick={() => setSort(key)}
      >
        {label}
      </button>
    </th>
  )
  return (
    <Card title={t('sources.title')}>
      {items.length === 0 ? (
        <EmptyState icon="queue" title={t('sources.empty')} inline />
      ) : (
        <>
          <label class="check">
            <input
              type="checkbox"
              name="failingOnly"
              checked={failingOnly}
              onChange={(e) => setFailingOnly(e.currentTarget.checked)}
            />{' '}
            {t('sources.failingOnly')}
          </label>
          {shown.length === 0 ? (
            <EmptyState icon="check" title={t('sources.noFailing')} inline />
          ) : (
            <Table label={t('sources.table')}>
              <thead>
                <tr>
                  <th scope="col">{t('col.ip')}</th>
                  {sortable('messages', t('col.messages'))}
                  <th scope="col" class="num">
                    {t('col.aligned')}
                  </th>
                  {sortable('failing', t('col.failing'))}
                  <th scope="col" class="num">
                    {t('col.dkim')}
                  </th>
                  <th scope="col" class="num">
                    {t('col.spf')}
                  </th>
                  <th scope="col">{t('col.headerFrom')}</th>
                  <th scope="col">{t('col.reporters')}</th>
                  <th scope="col">{t('col.first')}</th>
                  {sortable('lastSeen', t('col.last'), false)}
                </tr>
              </thead>
              <tbody>
                {shown.map((s) => (
                  <tr key={s.ip} data-source={s.ip}>
                    <th scope="row" class="mono">
                      {s.ip} {s.failing > 0 ? <Badge kind="error">{t('source.failing')}</Badge> : null}
                    </th>
                    <td class="num">{count(s.messages)}</td>
                    <td class="num">{count(s.aligned)}</td>
                    <td class="num">{count(s.failing)}</td>
                    <td class="num">{count(s.dkimAligned)}</td>
                    <td class="num">{count(s.spfAligned)}</td>
                    <td class="mono break">{s.headerFrom.join(', ')}</td>
                    <td class="break">{s.reporters.join(', ')}</td>
                    <td class="tnum">{formatTime(s.firstSeen)}</td>
                    <td class="tnum">{formatTime(s.lastSeen)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {items.length >= SOURCE_LIMIT ? <p class="muted">{t('sources.limit', { count: SOURCE_LIMIT })}</p> : null}
        </>
      )}
    </Card>
  )
}

function Reports({
  domain,
  list,
}: {
  domain: string
  list: ReturnType<typeof usePaged<DmarcReportListing>>
}): JSX.Element {
  const t = useT(adminDmarc)
  const more = useAction()
  return (
    <Card title={t('reports.title')}>
      <ErrorText error={list.error ?? more.error} />
      {list.data === undefined ? (
        list.error ? null : (
          <Loading message={t('loading')} />
        )
      ) : list.data.length === 0 ? (
        <EmptyState icon="mail" title={t('reports.empty')} inline />
      ) : (
        <>
          <Table label={t('reports.table')}>
            <thead>
              <tr>
                <th scope="col">{t('col.reporter')}</th>
                <th scope="col">{t('col.period')}</th>
                <th scope="col" class="num">
                  {t('col.messages')}
                </th>
                <th scope="col">{t('col.policy')}</th>
                <th scope="col">{t('col.authenticated')}</th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((r) => (
                <tr key={r.id} data-report={r.id}>
                  <th scope="row">
                    <a
                      href={formatRoute({ view: 'domains', id: domain, sub: 'dmarc', item: r.id })}
                      aria-label={t('reports.open', { id: r.reportId, org: r.org })}
                    >
                      {r.org}
                    </a>
                  </th>
                  <td class="tnum">{periodText(r.begin, r.end)}</td>
                  <td class="num">{count(r.messages)}</td>
                  <td class="mono">p={r.p}</td>
                  <td>
                    <Badge kind={r.authenticated ? 'ok' : 'muted'}>
                      {r.authenticated ? t('auth.yes') : t('auth.no')}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
          {list.next ? (
            <button type="button" disabled={more.busy} onClick={() => more.run(list.more)}>
              {t('reports.more')}
            </button>
          ) : null}
        </>
      )}
    </Card>
  )
}

function ReportDetail({ domain, id }: { domain: string; id: string }): JSX.Element {
  const t = useT(adminDmarc)
  const { session } = useApp()
  const report = useLoad(() => session.dmarc.report(domain, id), [domain, id])
  const gone = report.error !== null && report.data === undefined
  const r: DmarcReport | undefined = report.data
  const policy = r
    ? [
        `p=${r.p}`,
        r.sp ? `sp=${r.sp}` : null,
        r.pct === null ? null : `pct=${r.pct}`,
        r.adkim ? `adkim=${r.adkim}` : null,
        r.aspf ? `aspf=${r.aspf}` : null,
      ]
        .filter(Boolean)
        .join('; ')
    : ''
  return (
    <Page title={r ? t('report.title', { org: r.org }) : t('crumb.current')}>
      <div class="subbar">
        <Breadcrumb
          parent={t('crumb.current')}
          href={formatRoute({ view: 'domains', id: domain, sub: 'dmarc' })}
          label={t('report.back')}
          current={r?.reportId ?? id}
          mono
        />
      </div>
      {gone ? <ErrorText error={t('report.notFound')} /> : <ErrorText error={report.error} />}
      {r ? (
        <>
          <Card title={t('reports.title')}>
            <dl class="fields">
              <dt>{t('report.id')}</dt>
              <dd class="mono break">{r.reportId}</dd>
              <dt>{t('col.reporter')}</dt>
              <dd>{r.org}</dd>
              <dt>{t('report.contact')}</dt>
              <dd class="mono break">{r.email ?? '—'}</dd>
              <dt>{t('col.period')}</dt>
              <dd>{periodText(r.begin, r.end)}</dd>
              <dt>{t('report.policy')}</dt>
              <dd class="mono">{policy}</dd>
              <dt>{t('report.received')}</dt>
              <dd>{formatTime(r.receivedAt)}</dd>
              <dt>{t('col.authenticated')}</dt>
              <dd>{r.authenticated ? t('yes') : t('no')}</dd>
            </dl>
          </Card>
          <Card title={t('report.rows')}>
            <Table label={t('report.rowsTable')}>
              <thead>
                <tr>
                  <th scope="col">{t('col.ip')}</th>
                  <th scope="col" class="num">
                    {t('col.messages')}
                  </th>
                  <th scope="col">{t('col.disposition')}</th>
                  <th scope="col">{t('col.dkim')}</th>
                  <th scope="col">{t('col.spf')}</th>
                  <th scope="col">{t('col.headerFrom')}</th>
                  <th scope="col">{t('col.envelope')}</th>
                  <th scope="col">{t('col.reason')}</th>
                  <th scope="col">{t('col.results')}</th>
                </tr>
              </thead>
              <tbody>
                {r.records.map((row) => (
                  <tr key={row.seq}>
                    <th scope="row" class="mono">
                      {row.sourceIp}
                    </th>
                    <td class="num">{count(row.count)}</td>
                    <td>{row.disposition ?? '—'}</td>
                    <td>{row.dkimAligned === null ? '—' : row.dkimAligned ? t('yes') : t('no')}</td>
                    <td>{row.spfAligned === null ? '—' : row.spfAligned ? t('yes') : t('no')}</td>
                    <td class="mono break">{row.headerFrom ?? '—'}</td>
                    <td class="mono break">{row.envelopeFrom ?? '—'}</td>
                    <td class="break">{row.reason ?? '—'}</td>
                    <td class="mono break">
                      {row.auth.map((a) => (
                        <div key={`${a.kind}-${a.domain}-${a.selector}`}>
                          {a.kind} {a.domain}
                          {a.selector ? ` (${a.selector})` : ''} {a.result ?? '—'}
                        </div>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
        </>
      ) : report.loading ? (
        <Loading message={t('loading')} />
      ) : null}
    </Page>
  )
}

/** The `rua` addresses in the domain's published DMARC record, from its latest DNS check; null when it has none to read. */
function useRuaHint(domain: string): { addresses: string[] } | 'no-rua' | null {
  const { session } = useApp()
  const latest = useLoad(() => session.onboard.latestReport(domain).catch(() => null), [domain])
  const record = latest.data?.checks.find((c) => c.id === 'dmarc')?.found.find((v) => /^v=DMARC1/i.test(v.trim()))
  if (record === undefined) return null
  const addresses = ruaAddresses(record)
  return addresses.length === 0 ? 'no-rua' : { addresses }
}

function Periods({ days, onChange }: { days: Period; onChange: (days: Period) => void }): JSX.Element {
  const t = useT(adminDmarc)
  return (
    <fieldset class="period">
      <legend>{t('period.label')}</legend>
      {PERIODS.map((p) => (
        <button key={p} type="button" aria-pressed={p === days} onClick={() => onChange(p)}>
          {t('period.option', { count: p })}
        </button>
      ))}
    </fieldset>
  )
}

/** A domain's aggregate DMARC reports: the summary, the days, the sources and the reports of a period. */
export function DomainDmarc({ name, reportId }: { name: string; reportId: string | null }): JSX.Element {
  return reportId ? <ReportDetail domain={name} id={reportId} /> : <Overview name={name} />
}

function Overview({ name }: { name: string }): JSX.Element {
  const t = useT(adminDmarc)
  const { session, now } = useApp()
  const shown = displayDomain(canonicalDomain(name) ?? name)
  const [days, setDays] = useState<Period>(30)
  const domain = useLoad(() => session.directory.domain(name), [name])
  const server = useLoad(() => session.dmarc.enabled(), [])
  const summary = useLoad(() => session.dmarc.summary(name, days), [name, days])
  const sources = useLoad(() => session.dmarc.sources(name, days, SOURCE_LIMIT), [name, days])
  const list = usePaged((before) => session.dmarc.reports(name, before), [name])
  const hint = useRuaHint(name)
  const kept = server.data
  const stored = list.data === undefined ? undefined : list.data.length > 0
  const loaded = domain.data !== undefined && server.data !== undefined && (kept === null || stored !== undefined)
  const error = domain.error ?? server.error ?? (kept === null ? null : (summary.error ?? sources.error ?? list.error))
  const on = domain.data?.dmarcReports === true
  const notice =
    kept === null ? (
      <EmptyState icon="bans" title={t('unavailable')} />
    ) : !on ? (
      <div class="notice" data-state="off">
        <p class="notice-line">
          <strong>{t('off.title')}</strong>
        </p>
        <p class="notice-line">{t('off.detail')}</p>
        <p class="notice-line">
          <a class="button" href={formatRoute({ view: 'domains', id: name, sub: 'dmarc-setting' })}>
            {t('off.link')}
          </a>
        </p>
      </div>
    ) : kept === false ? (
      <div class="notice" data-state="server-off">
        <p class="notice-line">
          <strong>{t('serverOff.title')}</strong>
        </p>
        <p class="notice-line">{t('serverOff.detail')}</p>
      </div>
    ) : null
  return (
    <Page title={t('page.title', { domain: shown })}>
      <div class="subbar">
        <Breadcrumb
          parent={shown}
          href={formatRoute({ view: 'domains', id: name })}
          label={t('crumb.back', { domain: shown })}
          current={t('crumb.current')}
        />
      </div>
      <ErrorText error={error} />
      {loaded ? notice : error ? null : <Loading message={t('loading')} />}
      {loaded && kept !== null && (on || stored) ? <Alerts domain={name} /> : null}
      {loaded && stored === false && on && kept === true ? (
        <EmptyState
          icon="mail"
          title={t('empty.title')}
          detail={
            hint === 'no-rua'
              ? t('empty.noRua')
              : hint
                ? t('empty.rua', { addresses: hint.addresses.join(', ') })
                : t('empty.unknown')
          }
        />
      ) : null}
      {loaded && kept !== null && stored ? (
        <>
          <Periods days={days} onChange={setDays} />
          {summary.data === undefined ? (
            summary.error ? null : (
              <Loading message={t('loading')} />
            )
          ) : summary.data.reports === 0 ? (
            <EmptyState icon="mail" title={t('empty.period', { count: days })} inline />
          ) : (
            <>
              <Tiles summary={summary.data} />
              <Card title={t('chart.title')}>
                <DayChart days={chartDays(summary.data.byDay, days, now())} />
              </Card>
              {sources.data ? <Sources items={sources.data} /> : null}
            </>
          )}
          <Reports domain={name} list={list} />
        </>
      ) : null}
    </Page>
  )
}
