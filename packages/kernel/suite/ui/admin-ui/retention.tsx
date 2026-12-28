import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { formatTime } from '../../src/admin-ui/format.ts'
import { adminNav } from '../../src/admin-ui/nav.i18n.ts'
import {
  mailboxText,
  policyFromForm,
  ROLES,
  type RunReport,
  roleName,
  runSummary,
  scopeText,
} from '../../src/admin-ui/retention.ts'
import { adminRetention } from '../../src/admin-ui/retention.i18n.ts'
import { formatBytes } from '../../src/admin-ui/validate.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Trans, useT } from './i18n.tsx'
import { Badge, Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const EXPORT_STATUS = {
  running: 'exports.status.running',
  done: 'exports.status.done',
  failed: 'exports.status.failed',
} as const

export function Retention(): JSX.Element {
  const t = useT(adminRetention)
  const title = useT(adminNav)('section.retention')
  const { session } = useApp()
  const status = useLoad(() => session.retention.status(), [])
  if (status.data === undefined)
    return (
      <Page title={title}>
        {status.error ? <ErrorText error={status.error} /> : <Loading message={t('loading.page')} />}
      </Page>
    )
  if (status.data === null)
    return (
      <Page title={title}>
        <EmptyState icon="retention" title={t('off', { file: 'retention.ini' })} />
      </Page>
    )
  const s = status.data
  const hours = Math.round(s.intervalMs / 3_600_000)
  const logs = t('status.tombstones', { count: Math.round(s.tombstoneMaxAgeMs / 86_400_000) })
  return (
    <Page title={title}>
      <p class="muted">
        <Trans ns={adminRetention} k="status.archive" slots={{ archive: <span class="mono">{s.archive}</span> }} />{' '}
        {s.nextRunAt ? t('status.runsNext', { hours, next: formatTime(s.nextRunAt) }) : t('status.runs', { hours })}
        {s.tombstoneMaxAgeMs ? <> {logs}</> : null}
      </p>
      <Runs onRun={status.reload} last={s.lastRun} />
      <Policies />
      <Holds />
      <Exports />
      <Audit />
    </Page>
  )
}

function Runs({ last, onRun }: { last: RunReport | null; onRun: () => void }): JSX.Element {
  const t = useT(adminRetention)
  const { session, notify } = useApp()
  const action = useAction()
  const [report, setReport] = useState<RunReport | null>(last)
  const run = (dryRun: boolean) =>
    action.run(async () => {
      const r = await session.retention.run(dryRun)
      setReport(r)
      notify(runSummary(r))
      onRun()
    })
  return (
    <Card title={t('runs.title')}>
      {report ? (
        <p>
          {t(report.dryRun ? 'runs.dry' : 'runs.last', {
            time: formatTime(report.startedAt),
            summary: runSummary(report),
          })}
        </p>
      ) : (
        <p class="muted">{t('runs.none')}</p>
      )}
      {report?.errors.length ? (
        <ul>
          {report.errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      ) : null}
      {report?.items.length ? (
        <Table label={t('runs.table')}>
          <thead>
            <tr>
              <th scope="col">{t('col.account')}</th>
              <th scope="col">{t('field.mailbox')}</th>
              <th scope="col">{t('col.messages')}</th>
              <th scope="col">{t('col.size')}</th>
            </tr>
          </thead>
          <tbody>
            {report.items.map((i) => (
              <tr key={`${i.account}/${i.mailbox}`}>
                <th scope="row">{i.account}</th>
                <td>{i.mailbox}</td>
                <td class="tnum">{i.messages}</td>
                <td class="tnum">{formatBytes(i.bytes)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      ) : null}
      <ErrorText error={action.error} />
      <div class="actions">
        <button type="button" disabled={action.busy} onClick={() => void run(true)}>
          {t('runs.dryButton')}
        </button>
        <ConfirmButton label={t('runs.nowButton')} confirm={t('runs.nowConfirm')} onConfirm={() => run(false)} />
      </div>
    </Card>
  )
}

function Policies(): JSX.Element {
  const t = useT(adminRetention)
  const { session, notify } = useApp()
  const list = useLoad(() => session.retention.policies(), [])
  const action = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  const [scope, setScope] = useState('install')
  const [mailbox, setMailbox] = useState<string>(ROLES[0].value)
  const add = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const input = policyFromForm(formValues(e))
    setProblem(typeof input === 'string' ? input : null)
    if (typeof input === 'string') return
    void action.run(async () => {
      await session.retention.createPolicy(input)
      form.reset()
      notify(t('policies.added'))
      list.reload()
    })
  }
  return (
    <Card title={t('policies.title')}>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading message={t('loading.policies')} />
      ) : list.data.length === 0 ? (
        <p class="muted">{t('policies.empty')}</p>
      ) : (
        <Table label={t('policies.table')}>
          <thead>
            <tr>
              <th scope="col">{t('field.for')}</th>
              <th scope="col">{t('field.mailbox')}</th>
              <th scope="col">{t('col.deleteAfter')}</th>
              <th scope="col">{t('col.archiveFirst')}</th>
              <th scope="col">{t('col.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((p) => (
              <tr key={p.id}>
                <th scope="row">{scopeText(p.scope)}</th>
                <td>{mailboxText(p.mailbox)}</td>
                <td class="tnum">{t('policies.days', { count: p.days })}</td>
                <td>{p.archive ? t('yes') : t('no')}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label={t('delete')}
                      class="small"
                      confirm={t('policies.deleteConfirm')}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.retention.deletePolicy(p.id)
                          notify(t('policies.deleted'))
                          list.reload()
                        })
                      }
                    />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <form class="form" onSubmit={add}>
        <label>
          {t('field.for')}
          <select name="scope" value={scope} onChange={(e) => setScope((e.currentTarget as HTMLSelectElement).value)}>
            <option value="install">{t('scope.everyone')}</option>
            <option value="tenant">{t('scope.tenant')}</option>
            <option value="principal">{t('scope.principal')}</option>
          </select>
        </label>
        {scope !== 'install' && (
          <label>
            {scope === 'tenant' ? t('field.tenantId') : t('field.account')}
            <input name="target" required autocomplete="off" />
          </label>
        )}
        <label>
          {t('field.mailbox')}
          <select
            name="mailbox"
            value={mailbox}
            onChange={(e) => setMailbox((e.currentTarget as HTMLSelectElement).value)}
          >
            {ROLES.map((r) => (
              <option key={r.value} value={r.value}>
                {t('mailbox.special', { role: roleName(r.value) })}
              </option>
            ))}
            <option value="all">{t('mailbox.all')}</option>
            <option value="name">{t('mailbox.byName')}</option>
          </select>
        </label>
        {mailbox === 'name' && (
          <label>
            {t('field.mailboxName')}
            <input name="mailboxValue" required autocomplete="off" placeholder="Lists/haraka" />
          </label>
        )}
        <label>
          {t('field.days')}
          <input name="days" type="number" min={1} required defaultValue="30" />
        </label>
        <label class="check">
          <input name="archive" type="checkbox" /> {t('field.archive')}
        </label>
        <ErrorText error={problem} />
        <button type="submit" disabled={action.busy}>
          {t('policies.add')}
        </button>
      </form>
    </Card>
  )
}

function Holds(): JSX.Element {
  const t = useT(adminRetention)
  const { session, notify } = useApp()
  const list = useLoad(() => session.retention.holds(), [])
  const action = useAction()
  const [scope, setScope] = useState('principal')
  const place = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const target = (f.target ?? '').trim()
    void action.run(async () => {
      await session.retention.placeHold(
        scope === 'tenant' ? { type: 'tenant', tenant: target } : { type: 'principal', principal: target },
        (f.reason ?? '').trim(),
      )
      form.reset()
      notify(t('holds.placed', { target }))
      list.reload()
    })
  }
  return (
    <Card title={t('holds.title')}>
      <p class="muted">{t('holds.intro')}</p>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading message={t('loading.holds')} />
      ) : list.data.length === 0 ? (
        <p class="muted">{t('holds.empty')}</p>
      ) : (
        <Table label={t('holds.title')}>
          <thead>
            <tr>
              <th scope="col">{t('field.on')}</th>
              <th scope="col">{t('field.reason')}</th>
              <th scope="col">{t('col.placed')}</th>
              <th scope="col">{t('col.released')}</th>
              <th scope="col">{t('col.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((h) => (
              <tr key={h.id}>
                <th scope="row">{scopeText(h.scope)}</th>
                <td>{h.reason}</td>
                <td>
                  {formatTime(h.createdAt)} <span class="muted">{t('holds.by', { name: h.createdBy })}</span>
                </td>
                <td>
                  {h.releasedAt === null ? (
                    <Badge kind="warn">{t('holds.active')}</Badge>
                  ) : (
                    <>
                      {formatTime(h.releasedAt)}{' '}
                      <span class="muted">{t('holds.by', { name: h.releasedBy ?? '' })}</span>
                    </>
                  )}
                </td>
                <td>
                  <div class="actions">
                    {h.releasedAt === null && (
                      <ConfirmButton
                        label={t('holds.release')}
                        class="small"
                        confirm={t('holds.releaseConfirm', { scope: scopeText(h.scope) })}
                        onConfirm={() =>
                          action.run(async () => {
                            await session.retention.releaseHold(h.id)
                            notify(t('holds.released'))
                            list.reload()
                          })
                        }
                      />
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <form class="form" onSubmit={place}>
        <label>
          {t('field.on')}
          <select name="scope" value={scope} onChange={(e) => setScope((e.currentTarget as HTMLSelectElement).value)}>
            <option value="principal">{t('scope.principal')}</option>
            <option value="tenant">{t('scope.tenant')}</option>
          </select>
        </label>
        <label>
          {scope === 'tenant' ? t('field.tenantId') : t('field.account')}
          <input name="target" required autocomplete="off" />
        </label>
        <label>
          {t('field.reason')}
          <input name="reason" required autocomplete="off" />
        </label>
        <button class="danger" type="submit" disabled={action.busy}>
          {t('holds.place')}
        </button>
      </form>
    </Card>
  )
}

function Exports(): JSX.Element {
  const t = useT(adminRetention)
  const { session, notify } = useApp()
  const list = useLoad(() => session.retention.exports(), [])
  const action = useAction()
  const start = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const principal = (formValues(e).principal ?? '').trim()
    void action.run(async () => {
      const r = await session.retention.startExport(principal)
      form.reset()
      notify(t('exports.started', { name: r.name }))
      list.reload()
    })
  }
  return (
    <Card title={t('exports.title')}>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading message={t('loading.exports')} />
      ) : list.data.length === 0 ? (
        <p class="muted">{t('exports.empty')}</p>
      ) : (
        <Table label={t('exports.table')}>
          <thead>
            <tr>
              <th scope="col">{t('col.account')}</th>
              <th scope="col">{t('col.status')}</th>
              <th scope="col">{t('col.contents')}</th>
              <th scope="col">{t('col.where')}</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((x) => (
              <tr key={x.id}>
                <th scope="row">{x.name}</th>
                <td>
                  <Badge kind={x.status === 'done' ? 'ok' : x.status === 'failed' ? 'error' : 'warn'}>
                    {t(EXPORT_STATUS[x.status])}
                  </Badge>
                  {x.error ? <span class="muted"> {x.error}</span> : null}
                </td>
                <td class="tnum">
                  {[
                    t('exports.messages', { count: x.messages }),
                    t('exports.items', { count: x.objects }),
                    formatBytes(x.bytes),
                  ].join(', ')}
                </td>
                <td>
                  <div class="mono">{x.location}</div>
                  {x.status === 'done' ? (
                    <a href={session.api.url(session.retention.exportDownloadPath(x.id))} download>
                      {t('exports.download')}
                    </a>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <div class="actions">
        <button type="button" class="ghost" onClick={list.reload}>
          {t('exports.refresh')}
        </button>
      </div>
      <form class="form" onSubmit={start}>
        <label>
          {t('field.account')}
          <input name="principal" required autocomplete="off" />
        </label>
        <button type="submit" disabled={action.busy}>
          {t('exports.start')}
        </button>
      </form>
    </Card>
  )
}

function Audit(): JSX.Element {
  const t = useT(adminRetention)
  const { session } = useApp()
  const list = useLoad(() => session.retention.audit(), [])
  return (
    <Card title={t('audit.title')}>
      <ErrorText error={list.error} />
      {list.data === undefined ? (
        <Loading message={t('loading.audit')} />
      ) : list.data.length === 0 ? (
        <p class="muted">{t('audit.empty')}</p>
      ) : (
        <Table label={t('audit.title')}>
          <thead>
            <tr>
              <th scope="col">{t('col.when')}</th>
              <th scope="col">{t('col.who')}</th>
              <th scope="col">{t('col.what')}</th>
              <th scope="col">{t('col.detail')}</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((a) => (
              <tr key={a.id}>
                <th scope="row">{formatTime(a.at)}</th>
                <td>{a.actor}</td>
                <td>{a.action}</td>
                <td>{a.detail}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  )
}
