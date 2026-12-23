import { Fragment, type JSX } from 'preact'
import { dnsSummary } from '../../src/admin-ui/dns-status.ts'
import { formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import { parsePrometheus, summarize } from '../../src/admin-ui/metrics.ts'
import { attention } from '../../src/admin-ui/nav.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { jobFailing, jobText } from '../../src/admin-ui/storage.ts'
import { formatBytes } from '../../src/admin-ui/validate.ts'
import { useApp, useLoad } from './hooks.ts'
import { Icon } from './icons.tsx'
import { Badge, Card, ErrorText, Loading, Page, Table } from './widgets.tsx'

const n = (v: number | null) => (v === null ? 'n/a' : String(v))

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
  const items = todo === null ? [] : attention(todo)
  if (items.length === 0) return null
  return (
    <section class="attention" aria-label="Needs attention">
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
  { key: 'gc', label: 'Blob cleanup' },
  { key: 'sweep', label: 'Trash sweep' },
  { key: 'backup', label: 'Backup' },
] as const

/** The store's background jobs: the blob garbage collection that frees deleted mail and files, the Trash sweep and the backup. */
function StorageJobs(): JSX.Element {
  const { session, now } = useApp()
  const jobs = useLoad(() => session.storage.maintenance(), [])
  return (
    <Card title="Storage">
      <ErrorText error={jobs.error} />
      {jobs.data ? (
        <ul class="checks" aria-label="Storage jobs">
          {STORE_JOBS.map(({ key, label }) => {
            const job = jobs.data?.[key]
            return job ? (
              <li key={key} class="check-row">
                <span class={`status-dot ${jobFailing(job) ? 'dot-error' : 'dot-ok'}`} aria-hidden="true" />
                <span class="check-name">{label}</span>
                <span class="check-detail muted">{jobText(job, now())}</span>
                <Badge kind={jobFailing(job) ? 'error' : 'ok'}>{jobFailing(job) ? 'failing' : 'ok'}</Badge>
              </li>
            ) : null
          })}
        </ul>
      ) : jobs.loading ? (
        <Loading what="storage jobs" />
      ) : null}
    </Card>
  )
}

export function Dashboard(): JSX.Element {
  const { session, now } = useApp()
  const health = useLoad(() => session.server.readyz(), [])
  const metrics = useLoad(async () => parsePrometheus(await session.server.metrics()), [])
  const stats = useLoad(() => session.server.stats(), [])
  const refresh = () => {
    health.reload()
    metrics.reload()
    stats.reload()
  }
  const summary = metrics.data ? summarize(metrics.data) : null
  const healthOk = health.data?.ready ?? null
  return (
    <Page
      title="Dashboard"
      actions={
        <button type="button" onClick={refresh}>
          <Icon name="refresh" />
          <span>Refresh</span>
        </button>
      }
    >
      <Attention />
      <section class="kpi-strip" aria-label="Server summary">
        <div class="kpi">
          <div class="kpi-label">Health</div>
          <div class="kpi-value kpi-status">
            <span
              class={`status-dot ${healthOk === null ? 'dot-muted' : healthOk ? 'dot-ok' : 'dot-error'}`}
              aria-hidden="true"
            />
            <span>{healthOk === null ? '—' : healthOk ? 'Ready' : 'Not ready'}</span>
          </div>
          <div class="kpi-meta">
            {health.data
              ? `${health.data.checks.filter((c) => c.ok).length}/${health.data.checks.length} checks passing`
              : health.loading
                ? 'Checking…'
                : 'Unavailable'}
          </div>
        </div>
        <DnsKpi />
        <div class="kpi">
          <div class="kpi-label">Messages in</div>
          <div class="kpi-value num-inline">{summary ? n(summary.messagesIn) : '—'}</div>
          <div class="kpi-meta">{summary ? `${n(summary.sessionsTotal)} SMTP sessions` : 'Loading metrics…'}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Open connections</div>
          <div class="kpi-value num-inline">{summary ? n(summary.sessionsActive) : '—'}</div>
          <div class="kpi-meta">
            {summary ? `${n(summary.rejected)} 5xx · ${n(summary.tempfailed)} 4xx` : 'Active sessions'}
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Queue items</div>
          <div class="kpi-value num-inline">{stats.data ? String(stats.data.items) : '—'}</div>
          <div class="kpi-meta">{stats.data ? formatBytes(stats.data.bytes) : 'Pending delivery'}</div>
        </div>
      </section>

      <div class="grid">
        <Card title="Health">
          <ErrorText error={health.error} />
          {health.data ? (
            <>
              <div class="card-status-row">
                <Badge kind={health.data.ready ? 'ok' : 'error'}>{health.data.ready ? 'Ready' : 'Not ready'}</Badge>
              </div>
              <ul class="checks" aria-label="Health checks">
                {health.data.checks.map((c) => (
                  <li key={c.name} class="check-row">
                    <span class={`status-dot ${c.ok ? 'dot-ok' : 'dot-error'}`} aria-hidden="true" />
                    <span class="check-name">{c.name}</span>
                    {c.detail ? <span class="check-detail muted">{c.detail}</span> : null}
                    <Badge kind={c.ok ? 'ok' : 'error'}>{c.ok ? 'ok' : 'failing'}</Badge>
                  </li>
                ))}
              </ul>
            </>
          ) : health.loading ? (
            <Loading what="health" />
          ) : null}
        </Card>
        <Card title="Traffic">
          <ErrorText error={metrics.error} />
          {summary ? (
            <dl class="stats" aria-label="Traffic">
              <dt>Messages in</dt>
              <dd data-metric="messages-in">{n(summary.messagesIn)}</dd>
              <dt>SMTP sessions</dt>
              <dd data-metric="sessions">{n(summary.sessionsTotal)}</dd>
              <dt>Open connections</dt>
              <dd data-metric="connections">{n(summary.sessionsActive)}</dd>
              <dt>Rejected (5xx)</dt>
              <dd>{n(summary.rejected)}</dd>
              <dt>Temporary failures (4xx)</dt>
              <dd>{n(summary.tempfailed)}</dd>
              <dt>Plugin errors</dt>
              <dd>{n(summary.pluginErrors)}</dd>
            </dl>
          ) : metrics.loading ? (
            <Loading what="metrics" />
          ) : null}
        </Card>
        <StorageJobs />
        <Card title="Queue">
          <ErrorText error={stats.error} />
          {stats.data ? (
            <dl class="stats" aria-label="Queue">
              <dt>Items</dt>
              <dd data-metric="queue-items">{stats.data.items}</dd>
              <dt>Size</dt>
              <dd>{formatBytes(stats.data.bytes)}</dd>
              <dt>Oldest</dt>
              <dd>
                {stats.data.oldest === null
                  ? '—'
                  : `${formatTime(stats.data.oldest)} (${relativeTime(stats.data.oldest, now())})`}
              </dd>
              {Object.entries(stats.data.byClass).map(([cls, count]) => (
                <Fragment key={cls}>
                  <dt>Class {cls}</dt>
                  <dd>{count}</dd>
                </Fragment>
              ))}
            </dl>
          ) : stats.loading ? (
            <Loading what="queue statistics" />
          ) : null}
          <p class="card-foot">
            <a class="card-link" href={formatRoute({ view: 'queue' })}>
              Open the queue
            </a>
          </p>
        </Card>
      </div>
      {metrics.data ? (
        <details class="card metrics-disclosure">
          <summary>
            <span>All metrics</span>
            <span class="muted summary-count">
              {metrics.data.reduce(
                (total, f) => total + f.samples.filter((s) => !s.name.endsWith('_bucket')).length,
                0,
              )}{' '}
              series
            </span>
          </summary>
          <Table label="All metrics">
            <thead>
              <tr>
                <th scope="col">Metric</th>
                <th scope="col">Labels</th>
                <th scope="col" class="num">
                  Value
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
