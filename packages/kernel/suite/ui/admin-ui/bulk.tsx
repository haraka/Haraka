import { currentLocale, formatNumber } from 'haraka/i18n'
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
  doneText,
  groupLabel,
  groupName,
  groupTotal,
  rowTarget,
  targetFromForm,
} from '../../src/admin-ui/bulk.ts'
import { adminBulk } from '../../src/admin-ui/bulk.i18n.ts'
import { formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import { adminNav } from '../../src/admin-ui/nav.i18n.ts'
import { adminOperations } from '../../src/admin-ui/operations.i18n.ts'
import type { GroupBy, QueueTarget } from '../../src/admin-ui/server-api.ts'
import { adminCore } from './core.i18n.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Card, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

/** How many domains the server looks at when it groups by site. */
const BUSIEST_DOMAINS = 10_000

const count = (n: number): string => formatNumber(currentLocale(), n)

const BY: readonly GroupBy[] = ['site', 'domain', 'tenant', 'campaign', 'pool']

const SUSPEND_FOR = [
  ['3600000', 'duration.1h'],
  ['86400000', 'duration.1d'],
  ['', 'for.untilResumed'],
] as const

interface Pending {
  readonly action: BulkAction
  readonly key: string
  readonly n: number
  /** The pool picked for a move; unset while the select still shows its first option. */
  readonly to?: string
}

export function BulkQueue(): JSX.Element {
  const { session, notify, now } = useApp()
  const t = useT(adminBulk)
  const ops = useT(adminOperations)
  const core = useT(adminCore)
  const nav = useT(adminNav)
  const [by, setBy] = useState<GroupBy>('campaign')
  const [filter, setFilter] = useState<QueueTarget>({})
  const [cursors, setCursors] = useState<string[]>([])
  const cursor = cursors.at(-1)
  const summary = useLoad(() => session.server.summary(by, filter, cursor), [by, JSON.stringify(filter), cursor])
  const shaping = useLoad(() => session.outbound.view().catch(() => null), [])
  const pools = Object.keys(shaping.data?.pools ?? {})
  const action = useAction()
  const [pending, setPending] = useState<Pending | null>(null)
  const at = now()
  const movePool = pending?.to ?? pools[0] ?? ''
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
      notify(doneText(p.action, n, groupName(by, p.key)))
      summary.reload()
    })
  }
  const groups = summary.data?.groups ?? []
  return (
    <Page
      title={nav('section.bulk')}
      actions={
        <button type="button" onClick={summary.reload}>
          {ops('refresh')}
        </button>
      }
    >
      <p class="muted">{t('intro')}</p>
      <search aria-label={t('filter.label')}>
        <form class="toolbar" onSubmit={apply}>
          <label>
            {t('filter.by')}
            <select name="by">
              {BY.map((b) => (
                <option key={b} value={b} selected={b === by}>
                  {groupLabel(b)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('filter.tenant')}
            <input name="tenant" autocomplete="off" defaultValue={filter.tenant ?? ''} />
          </label>
          <label>
            {t('filter.campaign')}
            <input name="campaign" autocomplete="off" defaultValue={filter.campaign ?? ''} />
          </label>
          <label>
            {t('filter.pool')}
            <input name="pool" autocomplete="off" defaultValue={filter.pool ?? ''} />
          </label>
          <label>
            {t('filter.domain')}
            <input name="domain" autocomplete="off" defaultValue={filter.domain ?? ''} />
          </label>
          <label>
            {t('filter.category')}
            <select name="category">
              <option value="">{ops('any')}</option>
              {CATEGORIES.map((c) => (
                <option key={c} value={c} selected={c === filter.category}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <button type="submit">{t('filter.apply')}</button>
        </form>
      </search>
      <ErrorText error={summary.error ?? action.error} />
      {summary.data?.truncated ? <p class="muted">{t('truncated', { count: BUSIEST_DOMAINS })}</p> : null}
      {summary.data === undefined ? (
        summary.error ? null : (
          <Loading message={ops('loading.queue')} />
        )
      ) : groups.length === 0 ? (
        <EmptyState icon="queue" title={t('empty')} />
      ) : (
        <Table label={t('table.label')}>
          <thead>
            <tr>
              <th scope="col">{groupLabel(by)}</th>
              <th scope="col" class="num">
                {ops('status.ready')}
              </th>
              <th scope="col" class="num">
                {ops('status.deferred')}
              </th>
              <th scope="col" class="num">
                {ops('status.leased')}
              </th>
              <th scope="col" class="num">
                {ops('status.quarantined')}
              </th>
              <th scope="col">{ops('oldest')}</th>
              <th scope="col">{ops('nextAttempt')}</th>
              <th scope="col">{t('filter.category')}</th>
              <th scope="col">{ops('actions')}</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.key ?? ''} data-group={g.key ?? ''}>
                <th scope="row" class="mono break">
                  {groupName(by, g.key)}
                  {g.domains !== undefined ? (
                    <span class="muted"> {t('row.domains', { count: g.domains })}</span>
                  ) : null}
                </th>
                <td class="num">{count(g.ready)}</td>
                <td class="num">{count(g.deferred)}</td>
                <td class="num">{count(g.leased)}</td>
                <td class="num">{count(g.quarantined)}</td>
                <td class="tnum" title={formatTime(g.oldest)}>
                  {relativeTime(g.oldest, at)}
                </td>
                <td class="tnum">{g.nextAttempt === null ? '—' : relativeTime(g.nextAttempt, at)}</td>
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
              <th scope="row">{t('total')}</th>
              <td class="num" colSpan={4}>
                {t('total.page', { count: groups.reduce((n, g) => n + groupTotal(g), 0) })}
              </td>
              <td colSpan={4} />
            </tr>
          </tfoot>
        </Table>
      )}
      {pending ? (
        <Card title={core('action.confirm')}>
          <form class="form" onSubmit={confirm}>
            <p class="confirm-prompt">
              {confirmText(
                pending.action,
                by,
                pending.key,
                pending.n,
                pending.action === 'rebind' ? movePool : undefined,
                filter.category,
              )}
            </p>
            {pending.action === 'suspend' ? (
              <label>
                {t('for')}
                <select name="until">
                  {SUSPEND_FOR.map(([ms, label]) => (
                    <option key={label} value={ms}>
                      {label === 'for.untilResumed' ? t(label) : ops(label)}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {pending.action === 'rebind' ? (
              <label>
                {t('toPool')}
                <select
                  name="to"
                  value={movePool}
                  onChange={(e) => setPending({ ...pending, to: e.currentTarget.value })}
                >
                  {pools.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                  <option value="">{t('pool.default')}</option>
                </select>
              </label>
            ) : null}
            {pending.action === 'bounce' ? (
              <label>
                {t('bounceReason')}
                <input name="reason" required maxLength={512} autocomplete="off" />
              </label>
            ) : null}
            <div class="buttons">
              <button type="submit" class={pending.action === 'bounce' ? 'danger-solid' : ''} disabled={action.busy}>
                {core('action.confirm')}
              </button>
              <button type="button" onClick={() => setPending(null)}>
                {core('action.cancel')}
              </button>
            </div>
          </form>
        </Card>
      ) : null}
      <div class="buttons">
        {cursors.length ? (
          <button type="button" onClick={() => setCursors(cursors.slice(0, -1))}>
            {ops('page.previous')}
          </button>
        ) : null}
        {summary.data?.cursor ? (
          <button type="button" onClick={() => setCursors([...cursors, summary.data?.cursor as string])}>
            {ops('page.next')}
          </button>
        ) : null}
      </div>
    </Page>
  )
}
