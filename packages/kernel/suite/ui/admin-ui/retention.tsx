import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { formatTime } from '../../src/admin-ui/format.ts'
import { mailboxText, policyFromForm, type RunReport, runSummary, scopeText } from '../../src/admin-ui/retention.ts'
import { formatBytes } from '../../src/admin-ui/validate.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Badge, Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const ROLES = ['Trash', 'Junk', 'Sent', 'Drafts', 'Archive']

export function Retention(): JSX.Element {
  const { session } = useApp()
  const status = useLoad(() => session.retention.status(), [])
  if (status.data === undefined)
    return (
      <Page title="Retention">{status.error ? <ErrorText error={status.error} /> : <Loading what="retention" />}</Page>
    )
  if (status.data === null)
    return (
      <Page title="Retention">
        <EmptyState icon="retention" title="Retention is off. Set [main] enabled=true in retention.ini and restart." />
      </Page>
    )
  const s = status.data
  return (
    <Page title="Retention">
      <p class="muted">
        Archive: <span class="mono">{s.archive}</span>. Runs every {Math.round(s.intervalMs / 3_600_000)} h
        {s.nextRunAt ? `, next ${formatTime(s.nextRunAt)}` : ''}.
        {s.tombstoneMaxAgeMs ? ` Change logs are kept ${Math.round(s.tombstoneMaxAgeMs / 86_400_000)} days.` : ''}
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
    <Card title="Runs">
      {report ? (
        <p>
          {report.dryRun ? 'Dry run' : 'Last run'} {formatTime(report.startedAt)}: {runSummary(report)}.
        </p>
      ) : (
        <p class="muted">No run yet.</p>
      )}
      {report?.errors.length ? (
        <ul>
          {report.errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      ) : null}
      {report?.items.length ? (
        <Table label="By mailbox">
          <thead>
            <tr>
              <th scope="col">Account</th>
              <th scope="col">Mailbox</th>
              <th scope="col">Messages</th>
              <th scope="col">Size</th>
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
          Dry run
        </button>
        <ConfirmButton
          label="Run now"
          confirm="Delete every message the policies say is old now?"
          onConfirm={() => run(false)}
        />
      </div>
    </Card>
  )
}

function Policies(): JSX.Element {
  const { session, notify } = useApp()
  const list = useLoad(() => session.retention.policies(), [])
  const action = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  const [scope, setScope] = useState('install')
  const [mailbox, setMailbox] = useState('Trash')
  const add = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const input = policyFromForm(formValues(e))
    setProblem(typeof input === 'string' ? input : null)
    if (typeof input === 'string') return
    void action.run(async () => {
      await session.retention.createPolicy(input)
      form.reset()
      notify('Policy added')
      list.reload()
    })
  }
  return (
    <Card title="Policies">
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading what="policies" />
      ) : list.data.length === 0 ? (
        <p class="muted">No policies: nothing is deleted.</p>
      ) : (
        <Table label="Retention policies">
          <thead>
            <tr>
              <th scope="col">For</th>
              <th scope="col">Mailbox</th>
              <th scope="col">Delete after</th>
              <th scope="col">Archive first</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((p) => (
              <tr key={p.id}>
                <th scope="row">{scopeText(p.scope)}</th>
                <td>{mailboxText(p.mailbox)}</td>
                <td class="tnum">{p.days} days</td>
                <td>{p.archive ? 'Yes' : 'No'}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label="Delete"
                      class="small"
                      confirm="Delete this policy?"
                      onConfirm={() =>
                        action.run(async () => {
                          await session.retention.deletePolicy(p.id)
                          notify('Policy deleted')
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
          For
          <select name="scope" value={scope} onChange={(e) => setScope((e.currentTarget as HTMLSelectElement).value)}>
            <option value="install">Everyone</option>
            <option value="tenant">A tenant</option>
            <option value="principal">An account</option>
          </select>
        </label>
        {scope !== 'install' && (
          <label>
            {scope === 'tenant' ? 'Tenant id' : 'Account (login or address)'}
            <input name="target" required autocomplete="off" />
          </label>
        )}
        <label>
          Mailbox
          <select
            name="mailbox"
            value={mailbox}
            onChange={(e) => setMailbox((e.currentTarget as HTMLSelectElement).value)}
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {r} (special use)
              </option>
            ))}
            <option value="all">All mailboxes</option>
            <option value="name">A mailbox by name</option>
          </select>
        </label>
        {mailbox === 'name' && (
          <label>
            Mailbox name
            <input name="mailboxValue" required autocomplete="off" placeholder="Lists/haraka" />
          </label>
        )}
        <label>
          Delete messages older than (days)
          <input name="days" type="number" min={1} required defaultValue="30" />
        </label>
        <label class="check">
          <input name="archive" type="checkbox" /> Archive each message before deleting it
        </label>
        <ErrorText error={problem} />
        <button type="submit" disabled={action.busy}>
          Add policy
        </button>
      </form>
    </Card>
  )
}

function Holds(): JSX.Element {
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
      notify(`Hold placed on ${target}`)
      list.reload()
    })
  }
  return (
    <Card title="Legal holds">
      <p class="muted">
        While a hold is active nothing of the account or tenant is deleted: retention skips it, and what its users
        delete is kept hidden in the archive until the hold is released.
      </p>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading what="holds" />
      ) : list.data.length === 0 ? (
        <p class="muted">No holds.</p>
      ) : (
        <Table label="Legal holds">
          <thead>
            <tr>
              <th scope="col">On</th>
              <th scope="col">Reason</th>
              <th scope="col">Placed</th>
              <th scope="col">Released</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((h) => (
              <tr key={h.id}>
                <th scope="row">{scopeText(h.scope)}</th>
                <td>{h.reason}</td>
                <td>
                  {formatTime(h.createdAt)} <span class="muted">by {h.createdBy}</span>
                </td>
                <td>
                  {h.releasedAt === null ? (
                    <Badge kind="warn">Active</Badge>
                  ) : (
                    <>
                      {formatTime(h.releasedAt)} <span class="muted">by {h.releasedBy}</span>
                    </>
                  )}
                </td>
                <td>
                  <div class="actions">
                    {h.releasedAt === null && (
                      <ConfirmButton
                        label="Release"
                        class="small"
                        confirm={`Release the hold on ${scopeText(h.scope)}? Retention resumes and the kept copies are deleted at the next run.`}
                        onConfirm={() =>
                          action.run(async () => {
                            await session.retention.releaseHold(h.id)
                            notify('Hold released')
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
          On
          <select name="scope" value={scope} onChange={(e) => setScope((e.currentTarget as HTMLSelectElement).value)}>
            <option value="principal">An account</option>
            <option value="tenant">A tenant</option>
          </select>
        </label>
        <label>
          {scope === 'tenant' ? 'Tenant id' : 'Account (login or address)'}
          <input name="target" required autocomplete="off" />
        </label>
        <label>
          Reason
          <input name="reason" required autocomplete="off" />
        </label>
        <button class="danger" type="submit" disabled={action.busy}>
          Place hold
        </button>
      </form>
    </Card>
  )
}

function Exports(): JSX.Element {
  const { session, notify } = useApp()
  const list = useLoad(() => session.retention.exports(), [])
  const action = useAction()
  const start = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const principal = (formValues(e).principal ?? '').trim()
    void action.run(async () => {
      const r = await session.retention.startExport(principal)
      form.reset()
      notify(`Export of ${r.name} started`)
      list.reload()
    })
  }
  return (
    <Card title="Exports">
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading what="exports" />
      ) : list.data.length === 0 ? (
        <p class="muted">No exports.</p>
      ) : (
        <Table label="Mailbox exports">
          <thead>
            <tr>
              <th scope="col">Account</th>
              <th scope="col">Status</th>
              <th scope="col">Contents</th>
              <th scope="col">Where</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((x) => (
              <tr key={x.id}>
                <th scope="row">{x.name}</th>
                <td>
                  <Badge kind={x.status === 'done' ? 'ok' : x.status === 'failed' ? 'error' : 'warn'}>{x.status}</Badge>
                  {x.error ? <span class="muted"> {x.error}</span> : null}
                </td>
                <td class="tnum">
                  {x.messages} messages, {x.objects} calendar and contact items, {formatBytes(x.bytes)}
                </td>
                <td class="mono">{x.location}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <div class="actions">
        <button type="button" class="ghost" onClick={list.reload}>
          Refresh
        </button>
      </div>
      <form class="form" onSubmit={start}>
        <label>
          Account (login or address)
          <input name="principal" required autocomplete="off" />
        </label>
        <button type="submit" disabled={action.busy}>
          Export
        </button>
      </form>
    </Card>
  )
}

function Audit(): JSX.Element {
  const { session } = useApp()
  const list = useLoad(() => session.retention.audit(), [])
  return (
    <Card title="Audit trail">
      <ErrorText error={list.error} />
      {list.data === undefined ? (
        <Loading what="the audit trail" />
      ) : list.data.length === 0 ? (
        <p class="muted">Nothing yet.</p>
      ) : (
        <Table label="Audit trail">
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Who</th>
              <th scope="col">What</th>
              <th scope="col">Detail</th>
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
