import { currentLocale, formatNumber } from 'haraka/i18n'
import { Fragment, type JSX } from 'preact'
import { dnsSummary } from '../../src/admin-ui/dns-status.ts'
import { markerOf } from '../../src/admin-ui/dmarc.ts'
import { adminDmarc } from '../../src/admin-ui/dmarc.i18n.ts'
import { formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import { parsePrometheus, summarize } from '../../src/admin-ui/metrics.ts'
import { adminNav } from '../../src/admin-ui/nav.i18n.ts'
import { attention } from '../../src/admin-ui/nav.ts'
import { adminOperations } from '../../src/admin-ui/operations.i18n.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { jobFailing, jobText, type Maintenance } from '../../src/admin-ui/storage.ts'
import { formatBytes } from '../../src/admin-ui/validate.ts'
import { adminDashboard } from './dashboard.i18n.ts'
import { type Loaded, useApp, useLoad } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { Badge, Card, ErrorText, Loading, Page, Table } from './widgets.tsx'

const count = (v: number): string => formatNumber(currentLocale(), v)

/** The open DMARC alerts nobody acknowledged, across the domains that read reports; it opens the page of the first. */
function DmarcMarker(): JSX.Element | null {
  const { session } = useApp()
  const t = useT(adminDmarc)
  const found = useLoad(async () => {
    const flagged = new Set(
      (await session.directory.domains()).filter((d) => d.dmarcReports === true).map((d) => d.name),
    )
    return flagged.size === 0 ? null : markerOf(await session.dmarc.openAlerts(), flagged)
  }, [])
  if (!found.data) return null
  return (
    <a
      class="dmarc-marker"
      href={formatRoute({ view: 'domains', id: found.data.domain, sub: 'dmarc' })}
      aria-label={t('marker.count', { count: found.data.count })}
    >
      <span>{t('marker.label')}</span>
      <Badge kind="warn">{count(found.data.count)}</Badge>
    </a>
  )
}

function DnsKpi(): JSX.Element {
  const { dns } = useApp()
  const { dot, value, meta } = dnsSummary(dns)
  return (
    <a class="kpi kpi-link" href={formatRoute({ view: 'domains' })} data-kpi="dns">
      <div class="kpi-label">DNS</div>
      <div class="kpi-value kpi-status">
        <span class={`status-dot ${dot}`} aria-hidden="true" />
        <span>{value}</span>
      </div>
      <div class="kpi-meta">{meta}</div>
    </a>
  )
}

/** What the navigation's red badges count, a row each, each opening the place to deal with it. */
function Attention(): JSX.Element | null {
  const { todo } = useApp()
  const t = useT(adminDashboard)
  const items = todo === null ? [] : attention(todo)
  if (items.length === 0) return null
  return (
    <section class="attention" aria-label={t('attention.label')}>
      <ul>
        {items.map((i) => (
          <li key={i.label} class="attention-item">
            {i.href === null ? (
              <div class="attention-row">
                <span class="status-dot dot-error" aria-hidden="true" />
                <span class="attention-label">
                  {i.label}
                  {i.detail ? <span class="attention-detail">{i.detail}</span> : null}
                </span>
              </div>
            ) : (
              <a class="attention-row" href={i.href}>
                <span class="status-dot dot-error" aria-hidden="true" />
                <span class="attention-label">{i.label}</span>
                <Icon name="chevronRight" />
              </a>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

const STORE_JOBS = [
  { key: 'gc', label: 'job.gc' },
  { key: 'sweep', label: 'job.sweep' },
  { key: 'backup', label: 'job.backup' },
] as const

/** The store's background jobs: the blob garbage collection that frees deleted mail and files, the Trash sweep and the backup. */
function StorageJobs({ jobs }: { jobs: Loaded<Maintenance> }): JSX.Element {
  const { now } = useApp()
  const t = useT(adminDashboard)
  return (
    <Card title={t('storage')}>
      <ErrorText error={jobs.error} />
      {jobs.data ? (
        <ul class="checks" aria-label={t('storage.jobs')}>
          {STORE_JOBS.map(({ key, label }) => {
            const job = jobs.data?.[key]
            return job ? (
              <li key={key} class="check-row">
                <span class={`status-dot ${jobFailing(job) ? 'dot-error' : 'dot-ok'}`} aria-hidden="true" />
                <span class="check-name">{t(label)}</span>
                <span class="check-detail muted">{jobText(job, now())}</span>
                <Badge kind={jobFailing(job) ? 'error' : 'ok'}>{jobFailing(job) ? t('failing') : t('ok')}</Badge>
              </li>
            ) : null
          })}
        </ul>
      ) : jobs.loading ? (
        <Loading message={t('loading.storage')} />
      ) : null}
    </Card>
  )
}

export function Dashboard(): JSX.Element {
  const { session, now, reloadStatus } = useApp()
  const t = useT(adminDashboard)
  const ops = useT(adminOperations)
  const nav = useT(adminNav)
  const n = (v: number | null) => (v === null ? t('na') : count(v))
  const health = useLoad(() => session.server.readyz(), [])
  const metrics = useLoad(async () => parsePrometheus(await session.server.metrics()), [])
  const stats = useLoad(() => session.server.stats(), [])
  const jobs = useLoad(() => session.storage.maintenance(), [])
  const refresh = () => {
    health.reload()
    metrics.reload()
    stats.reload()
    jobs.reload()
    reloadStatus()
  }
  const summary = metrics.data ? summarize(metrics.data) : null
  const healthOk = health.data?.ready ?? null
  return (
    <Page
      title={nav('section.dashboard')}
      actions={
        <button type="button" onClick={refresh}>
          <Icon name="refresh" />
          <span>{ops('refresh')}</span>
        </button>
      }
    >
      <Attention />
      <DmarcMarker />
      <section class="kpi-strip" aria-label={t('summary.label')}>
        <div class="kpi">
          <div class="kpi-label">{t('health')}</div>
          <div class="kpi-value kpi-status">
            <span
              class={`status-dot ${healthOk === null ? 'dot-muted' : healthOk ? 'dot-ok' : 'dot-error'}`}
              aria-hidden="true"
            />
            <span>{healthOk === null ? '—' : healthOk ? t('ready') : t('notReady')}</span>
          </div>
          <div class="kpi-meta">
            {health.data
              ? t('checks', {
                  passing: health.data.checks.filter((c) => c.ok).length,
                  count: health.data.checks.length,
                })
              : health.loading
                ? t('checking')
                : t('unavailable')}
          </div>
        </div>
        <DnsKpi />
        <div class="kpi">
          <div class="kpi-label">{t('messagesIn')}</div>
          <div class="kpi-value num-inline">{summary ? n(summary.messagesIn) : '—'}</div>
          <div class="kpi-meta">
            {summary
              ? summary.sessionsTotal === null
                ? t('sessions.unknown')
                : t('sessions', { count: summary.sessionsTotal })
              : t('loading.metrics')}
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-label">{t('openConnections')}</div>
          <div class="kpi-value num-inline">{summary ? n(summary.sessionsActive) : '—'}</div>
          <div class="kpi-meta">
            {summary
              ? t('rejections', { rejected: n(summary.rejected), tempfailed: n(summary.tempfailed) })
              : t('activeSessions')}
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-label">{t('queueItems')}</div>
          <div class="kpi-value num-inline">{stats.data ? count(stats.data.items) : '—'}</div>
          <div class="kpi-meta">{stats.data ? formatBytes(stats.data.bytes) : t('pendingDelivery')}</div>
        </div>
      </section>

      <div class="grid">
        <Card title={t('health')}>
          <ErrorText error={health.error} />
          {health.data ? (
            <>
              <div class="card-status-row">
                <Badge kind={health.data.ready ? 'ok' : 'error'}>
                  {health.data.ready ? t('ready') : t('notReady')}
                </Badge>
              </div>
              <ul class="checks" aria-label={t('health.checks')}>
                {health.data.checks.map((c) => (
                  <li key={c.name} class="check-row">
                    <span class={`status-dot ${c.ok ? 'dot-ok' : 'dot-error'}`} aria-hidden="true" />
                    <span class="check-name">{c.name}</span>
                    {c.detail ? <span class="check-detail muted">{c.detail}</span> : null}
                    <Badge kind={c.ok ? 'ok' : 'error'}>{c.ok ? t('ok') : t('failing')}</Badge>
                  </li>
                ))}
              </ul>
            </>
          ) : health.loading ? (
            <Loading message={t('loading.health')} />
          ) : null}
        </Card>
        <Card title={t('traffic')}>
          <ErrorText error={metrics.error} />
          {summary ? (
            <dl class="stats" aria-label={t('traffic')}>
              <dt>{t('messagesIn')}</dt>
              <dd data-metric="messages-in">{n(summary.messagesIn)}</dd>
              <dt>{t('traffic.sessions')}</dt>
              <dd data-metric="sessions">{n(summary.sessionsTotal)}</dd>
              <dt>{t('openConnections')}</dt>
              <dd data-metric="connections">{n(summary.sessionsActive)}</dd>
              <dt>{t('traffic.rejected')}</dt>
              <dd>{n(summary.rejected)}</dd>
              <dt>{t('traffic.tempfailed')}</dt>
              <dd>{n(summary.tempfailed)}</dd>
              <dt>{t('traffic.pluginErrors')}</dt>
              <dd>{n(summary.pluginErrors)}</dd>
            </dl>
          ) : metrics.loading ? (
            <Loading message={t('loading.metrics')} />
          ) : null}
        </Card>
        <StorageJobs jobs={jobs} />
        <Card title={t('queue')}>
          <ErrorText error={stats.error} />
          {stats.data ? (
            <dl class="stats" aria-label={t('queue')}>
              <dt>{t('queue.items')}</dt>
              <dd data-metric="queue-items">{count(stats.data.items)}</dd>
              <dt>{t('queue.size')}</dt>
              <dd>{formatBytes(stats.data.bytes)}</dd>
              <dt>{ops('oldest')}</dt>
              <dd>
                {stats.data.oldest === null
                  ? '—'
                  : `${formatTime(stats.data.oldest)} (${relativeTime(stats.data.oldest, now())})`}
              </dd>
              {Object.entries(stats.data.byClass).map(([cls, total]) => (
                <Fragment key={cls}>
                  <dt>{t('queue.class', { name: cls })}</dt>
                  <dd>{count(total)}</dd>
                </Fragment>
              ))}
            </dl>
          ) : stats.loading ? (
            <Loading message={t('loading.queue')} />
          ) : null}
          <p class="card-foot">
            <a class="card-link" href={formatRoute({ view: 'queue' })}>
              {t('queue.open')}
            </a>
          </p>
        </Card>
      </div>
      {metrics.data ? (
        <details class="card metrics-disclosure">
          <summary>
            <span>{t('metrics.title')}</span>
            <span class="muted summary-count">
              {t('metrics.series', {
                count: metrics.data.reduce(
                  (total, f) => total + f.samples.filter((s) => !s.name.endsWith('_bucket')).length,
                  0,
                ),
              })}
            </span>
          </summary>
          <Table label={t('metrics.title')}>
            <thead>
              <tr>
                <th scope="col">{t('metrics.metric')}</th>
                <th scope="col">{t('metrics.labels')}</th>
                <th scope="col" class="num">
                  {t('metrics.value')}
                </th>
              </tr>
            </thead>
            <tbody>
              {metrics.data.flatMap((f) =>
                f.samples
                  .filter((s) => !s.name.endsWith('_bucket'))
                  .map((s) => {
                    const entries = Object.entries(s.labels)
                    return (
                      <tr key={`${s.name}${JSON.stringify(s.labels)}`}>
                        <td class="mono" title={f.help}>
                          {s.name}
                        </td>
                        <td>
                          {entries.length ? (
                            <span class="label-pills">
                              {entries.map(([k, v]) => (
                                <span key={k} class="label-pill mono">
                                  {k}={v}
                                </span>
                              ))}
                            </span>
                          ) : (
                            <span class="muted">—</span>
                          )}
                        </td>
                        <td class="num mono">{s.value}</td>
                      </tr>
                    )
                  }),
              )}
            </tbody>
          </Table>
        </details>
      ) : null}
    </Page>
  )
}
