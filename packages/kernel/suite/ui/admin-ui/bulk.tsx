import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import {
  type BulkAction,
  actionLabel,
  actionsFor,
  affected,
  CATEGORIES,
  categoriesText,
  confirmText,
  GROUP_LABEL,
  groupName,
  groupTotal,
  rowTarget,
  targetFromForm,
} from '../../src/admin-ui/bulk.ts'
import { formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import type { GroupBy, QueueTarget } from '../../src/admin-ui/server-api.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Card, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const BY: readonly GroupBy[] = ['site', 'domain', 'tenant', 'campaign', 'pool']

const SUSPEND_FOR = [
  ['3600000', '1 hour'],
  ['86400000', '1 day'],
  ['', 'Until resumed'],
] as const

interface Pending {
  readonly action: BulkAction
  readonly key: string
  readonly n: number
}

export function BulkQueue(): JSX.Element {
  const { session, notify, now } = useApp()
  const [by, setBy] = useState<GroupBy>('campaign')
  const [filter, setFilter] = useState<QueueTarget>({})
  const [cursors, setCursors] = useState<string[]>([])
  const cursor = cursors.at(-1)
  const summary = useLoad(() => session.server.summary(by, filter, cursor), [by, JSON.stringify(filter), cursor])
  const shaping = useLoad(() => session.outbound.view().catch(() => null), [])
  const pools = Object.keys(shaping.data?.pools ?? {})
  const action = useAction()
  const [pending, setPending] = useState<Pending | null>(null)
  const t = now()
  const apply = (e: Event) => {
    const f = formValues(e)
    setBy(f.by as GroupBy)
    setFilter(targetFromForm(f))
    setCursors([])
    setPending(null)
    // an unchanged filter changes no dependency of the load: Show still reads the queue again
    summary.reload()
  }
  const confirm = (e: Event) => {
    const p = pending as Pending
    const f = formValues(e)
    const target = rowTarget(by, p.key, filter)
    void action.run(async () => {
      setPending(null)
      let n: number
      if (p.action === 'suspend')
        n = await session.server.suspend(target, f.until ? Date.now() + Number(f.until) : null)
      else if (p.action === 'resume') n = await session.server.resume(target)
      else if (p.action === 'retry') n = await session.server.retryTarget(target)
      else if (p.action === 'rebind') n = await session.server.rebind(target, f.to || null)
      else n = await session.server.bounce(target, f.reason?.trim() ?? '')
      notify(`${actionLabel(p.action)}: ${n} item${n === 1 ? '' : 's'} of ${groupName(by, p.key)}`)
      summary.reload()
    })
  }
  const groups = summary.data?.groups ?? []
  return (
    <Page
      title="Bulk queue"
      actions={
        <button type="button" onClick={summary.reload}>
          Refresh
        </button>
      }
    >
      <p class="muted">
        Queued mail by MX site, domain, tenant, campaign or egress pool, counted by the queue store, with why its
        deferred recipients failed. Act on a whole group, or only its items failing with one category: each action says
        how many items it changes and asks to confirm.
      </p>
      <search aria-label="Bulk queue filter">
        <form class="toolbar" onSubmit={apply}>
          <label>
            Group by
            <select name="by">
              {BY.map((b) => (
                <option key={b} value={b} selected={b === by}>
                  {GROUP_LABEL[b]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Tenant
            <input name="tenant" autocomplete="off" defaultValue={filter.tenant ?? ''} />
          </label>
          <label>
            Campaign
            <input name="campaign" autocomplete="off" defaultValue={filter.campaign ?? ''} />
          </label>
          <label>
            Pool
            <input name="pool" autocomplete="off" defaultValue={filter.pool ?? ''} />
          </label>
          <label>
            Domain
            <input name="domain" autocomplete="off" defaultValue={filter.domain ?? ''} />
          </label>
          <label>
            Failing with
            <select name="category">
              <option value="">Any</option>
              {CATEGORIES.map((c) => (
                <option key={c} value={c} selected={c === filter.category}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <button type="submit">Show</button>
        </form>
      </search>
      <ErrorText error={summary.error ?? action.error} />
      {summary.data?.truncated ? (
        <p class="muted">Sites of the busiest 10,000 domains only: narrow the filter to see the rest.</p>
      ) : null}
      {summary.data === undefined ? (
        summary.error ? null : (
          <Loading what="the queue" />
        )
      ) : groups.length === 0 ? (
        <EmptyState icon="queue" title="No queued mail matches." />
      ) : (
        <Table label="Queue groups">
          <thead>
            <tr>
              <th scope="col">{GROUP_LABEL[by]}</th>
              <th scope="col" class="num">
                Ready
              </th>
              <th scope="col" class="num">
                Deferred
              </th>
              <th scope="col" class="num">
                Being delivered
              </th>
              <th scope="col" class="num">
                Quarantined
              </th>
              <th scope="col">Oldest</th>
              <th scope="col">Next attempt</th>
              <th scope="col">Failing with</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.key ?? ''} data-group={g.key ?? ''}>
                <th scope="row" class="mono break">
                  {groupName(by, g.key)}
                  {g.domains !== undefined ? <span class="muted"> ({g.domains} domains)</span> : null}
                </th>
                <td class="num">{g.ready}</td>
                <td class="num">{g.deferred}</td>
                <td class="num">{g.leased}</td>
                <td class="num">{g.quarantined}</td>
                <td class="tnum" title={formatTime(g.oldest)}>
                  {relativeTime(g.oldest, t)}
                </td>
                <td class="tnum">{g.nextAttempt === null ? '—' : relativeTime(g.nextAttempt, t)}</td>
                <td class="break">{categoriesText(g.categories)}</td>
                <td>
                  <div class="actions">
                    {actionsFor(by, g.key, filter.category).map((a) => (
                      <button
                        key={a}
                        type="button"
                        class={a === 'bounce' ? 'danger small' : 'small'}
                        disabled={action.busy}
                        onClick={() =>
                          setPending({ action: a, key: g.key as string, n: affected(a, g, filter.category) })
                        }
                      >
                        {actionLabel(a)}
                      </button>
                    ))}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total</th>
              <td class="num" colSpan={4}>
                {groups.reduce((n, g) => n + groupTotal(g), 0)} on this page
              </td>
              <td colSpan={4} />
            </tr>
          </tfoot>
        </Table>
      )}
      {pending ? (
        <Card title="Confirm">
          <form class="form" onSubmit={confirm}>
            <p class="confirm-prompt">
              {confirmText(pending.action, by, pending.key, pending.n, undefined, filter.category)}
            </p>
            {pending.action === 'suspend' ? (
              <label>
                For
                <select name="until">
                  {SUSPEND_FOR.map(([ms, label]) => (
                    <option key={label} value={ms}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {pending.action === 'rebind' ? (
              <label>
                To pool
                <select name="to">
                  {pools.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                  <option value="">Default pool selection</option>
                </select>
              </label>
            ) : null}
            {pending.action === 'bounce' ? (
              <label>
                Reason (in the bounce message)
                <input name="reason" required maxLength={512} autocomplete="off" />
              </label>
            ) : null}
            <div class="buttons">
              <button type="submit" class={pending.action === 'bounce' ? 'danger-solid' : ''} disabled={action.busy}>
                Confirm
              </button>
              <button type="button" onClick={() => setPending(null)}>
                Cancel
              </button>
            </div>
          </form>
        </Card>
      ) : null}
      <div class="buttons">
        {cursors.length ? (
          <button type="button" onClick={() => setCursors(cursors.slice(0, -1))}>
            Previous page
          </button>
        ) : null}
        {summary.data?.cursor ? (
          <button type="button" onClick={() => setCursors([...cursors, summary.data?.cursor as string])}>
            Next page
          </button>
        ) : null}
      </div>
    </Page>
  )
}
