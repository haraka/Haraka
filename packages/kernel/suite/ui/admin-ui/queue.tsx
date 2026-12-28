import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import {
  addressText,
  changeValue,
  explainRows,
  filterFromForm,
  itemState,
  lastError,
  pendingRecipients,
  removedText,
  replyText,
} from '../../src/admin-ui/queue.ts'
import { adminNav } from '../../src/admin-ui/nav.i18n.ts'
import { adminOperations } from '../../src/admin-ui/operations.i18n.ts'
import { adminQueue } from '../../src/admin-ui/queue.i18n.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import type { QueueFilter } from '../../src/admin-ui/server-api.ts'
import { formatBytes } from '../../src/admin-ui/validate.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Icon } from './icons.tsx'
import { useT } from './i18n.tsx'
import { Badge, Breadcrumb, Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const STATE_KIND = { ready: 'ok', deferred: 'warn', leased: 'muted', quarantined: 'error' } as const
const ITEM_STATE = {
  ready: 'item.ready',
  deferred: 'item.deferred',
  leased: 'item.leased',
  quarantined: 'item.quarantined',
} as const
const RCPT_STATUS = {
  pending: 'rcpt.pending',
  delivered: 'rcpt.delivered',
  deferred: 'rcpt.deferred',
  bounced: 'rcpt.bounced',
} as const

export function Queue(): JSX.Element {
  const { session, now, notify } = useApp()
  const t = useT(adminQueue)
  const ops = useT(adminOperations)
  const nav = useT(adminNav)
  const [filter, setFilter] = useState<QueueFilter>({})
  const [cursors, setCursors] = useState<string[]>([])
  const cursor = cursors.at(-1)
  const list = useLoad(
    () => session.server.queue(filter, { limit: 50, ...(cursor ? { cursor } : {}) }),
    [JSON.stringify(filter), cursor],
  )
  const action = useAction()
  const apply = (e: Event) => {
    setFilter(filterFromForm(formValues(e), now()))
    setCursors([])
    // an unchanged filter changes no dependency of the load: Filter still reads the queue again
    list.reload()
  }
  const at = now()
  return (
    <Page
      title={nav('section.queue')}
      actions={
        <>
          <button type="button" onClick={list.reload}>
            <Icon name="refresh" />
            <span>{ops('refresh')}</span>
          </button>
          <button
            type="button"
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                const n = await session.server.retry(filter)
                notify(t('retry.started', { count: n }))
                list.reload()
              })
            }
          >
            {t('retry.matching')}
          </button>
        </>
      }
    >
      <search aria-label={t('filter.label')}>
        <form class="toolbar" onSubmit={apply}>
          <label>
            {t('filter.state')}
            <select name="state">
              <option value="">{ops('any')}</option>
              <option value="ready">{ops('status.ready')}</option>
              <option value="deferred">{ops('status.deferred')}</option>
              <option value="leased">{ops('status.leased')}</option>
              <option value="quarantined">{ops('status.quarantined')}</option>
            </select>
          </label>
          <label>
            {t('filter.class')}
            <select name="class">
              <option value="">{ops('any')}</option>
              <option value="remote">remote</option>
              <option value="local">local</option>
              <option value="dsn">dsn</option>
              <option value="report">report</option>
            </select>
          </label>
          <label>
            {t('filter.domain')}
            <input name="domain" autocomplete="off" />
          </label>
          <label>
            {t('filter.from')}
            <input name="from" autocomplete="off" />
          </label>
          <label>
            {t('filter.rcpt')}
            <input name="rcpt" autocomplete="off" />
          </label>
          <label>
            {t('filter.older')}
            <input name="olderThanMinutes" inputMode="numeric" size={5} />
          </label>
          <button type="submit">{t('filter.apply')}</button>
        </form>
      </search>
      {filter.state ? null : <p class="muted">{t('state.note')}</p>}
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        list.error ? null : (
          <Loading message={ops('loading.queue')} />
        )
      ) : list.data.items.length === 0 ? (
        <EmptyState icon="queue" title={t('empty')} />
      ) : (
        <Table label={t('table.label')}>
          <thead>
            <tr>
              <th scope="col">{t('col.from')}</th>
              <th scope="col">{t('col.to')}</th>
              <th scope="col">{t('col.destination')}</th>
              <th scope="col">{ops('state')}</th>
              <th scope="col" class="num">
                {t('col.attempts')}
              </th>
              <th scope="col">{ops('nextAttempt')}</th>
              <th scope="col">{t('col.lastError')}</th>
              <th scope="col">{ops('actions')}</th>
            </tr>
          </thead>
          <tbody>
            {list.data.items.map((it) => {
              const state = itemState(it, at, filter.state)
              return (
                <tr key={it.id} data-queue-id={it.id}>
                  <th scope="row" class="mono">
                    <a href={formatRoute({ view: 'queue', id: it.id })}>{addressText(it.mailFrom)}</a>
                  </th>
                  <td class="mono break">{pendingRecipients(it).join(', ')}</td>
                  <td class="mono">
                    {it.destination.class} → {it.destination.domain}
                  </td>
                  <td>
                    <Badge kind={STATE_KIND[state]}>{t(ITEM_STATE[state])}</Badge>
                  </td>
                  <td class="num">{it.attempts}</td>
                  <td class="tnum">{state === 'deferred' ? relativeTime(it.nextAttemptAt, at) : '—'}</td>
                  <td class="break">{lastError(it)}</td>
                  <td>
                    <div class="actions">
                      {state === 'quarantined' ? (
                        <ConfirmButton
                          label={t('release')}
                          confirm={t('release.confirm')}
                          onConfirm={() =>
                            action.run(async () => {
                              await session.server.release(it.id)
                              notify(t('release.done'))
                              list.reload()
                            })
                          }
                        />
                      ) : null}
                      <ConfirmButton
                        label={t('delete')}
                        confirm={t('delete.confirm')}
                        onConfirm={() =>
                          action.run(async () => {
                            notify(removedText(await session.server.remove(it.id)))
                            list.reload()
                          })
                        }
                      />
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </Table>
      )}
      <div class="buttons">
        {cursors.length ? (
          <button type="button" onClick={() => setCursors(cursors.slice(0, -1))}>
            {ops('page.previous')}
          </button>
        ) : null}
        {list.data?.cursor ? (
          <button type="button" onClick={() => setCursors([...cursors, list.data?.cursor as string])}>
            {ops('page.next')}
          </button>
        ) : null}
      </div>
    </Page>
  )
}

export function QueueDetail({ id, explain }: { id: string; explain: boolean }): JSX.Element {
  const { session, navigate, notify, now } = useApp()
  const t = useT(adminQueue)
  const ops = useT(adminOperations)
  const nav = useT(adminNav)
  const item = useLoad(() => session.server.item(id), [id])
  const why = useLoad(() => (explain ? session.server.explain(id) : Promise.resolve(null)), [id, explain])
  const action = useAction()
  const it = item.data
  const at = now()
  return (
    <Page title={t('detail.title')}>
      <div class="subbar">
        <Breadcrumb
          parent={nav('section.queue')}
          href={formatRoute({ view: 'queue' })}
          label={t('detail.back')}
          current={id}
          mono
        />
      </div>
      <ErrorText error={item.error ?? action.error} />
      {it === undefined ? (
        item.error ? null : (
          <Loading message={t('loading.item')} />
        )
      ) : (
        <>
          <Card title={t('detail.message')}>
            <dl class="fields">
              <dt>{t('detail.queueId')}</dt>
              <dd class="mono">{it.id}</dd>
              <dt>{t('detail.traceId')}</dt>
              <dd class="mono">{it.traceId}</dd>
              <dt>{t('col.from')}</dt>
              <dd class="mono">{addressText(it.mailFrom)}</dd>
              <dt>{t('col.destination')}</dt>
              <dd class="mono">
                {it.destination.relay
                  ? t('destination.relay', {
                      class: it.destination.class,
                      domain: it.destination.domain,
                      transport: it.destination.transport,
                      relay: `${it.destination.relay.host}:${it.destination.relay.port}`,
                    })
                  : t('destination.direct', {
                      class: it.destination.class,
                      domain: it.destination.domain,
                      transport: it.destination.transport,
                    })}
              </dd>
              <dt>{ops('state')}</dt>
              <dd>
                <Badge kind={STATE_KIND[itemState(it, at)]}>{t(ITEM_STATE[itemState(it, at)])}</Badge>
                {it.quarantined ? ` ${it.quarantined.reason}` : ''}
              </dd>
              <dt>{t('detail.size')}</dt>
              <dd class="tnum">{formatBytes(it.size)}</dd>
              <dt>{t('detail.queued')}</dt>
              <dd class="tnum">
                {formatTime(it.queuedAt)} ({relativeTime(it.queuedAt, at)})
              </dd>
              <dt>{t('col.attempts')}</dt>
              <dd class="tnum">{it.attempts}</dd>
              <dt>{ops('nextAttempt')}</dt>
              <dd class="tnum">{formatTime(it.nextAttemptAt)}</dd>
              <dt>{t('detail.receivedFrom')}</dt>
              <dd class="mono">{it.origin.remoteIp ?? '—'}</dd>
            </dl>
          </Card>
          <Card title={t('rcpts.title')}>
            <Table label={t('rcpts.title')}>
              <thead>
                <tr>
                  <th scope="col">{t('rcpts.col.recipient')}</th>
                  <th scope="col">{t('rcpts.col.status')}</th>
                  <th scope="col">{t('col.attempts')}</th>
                  <th scope="col">{t('rcpts.col.lastReply')}</th>
                </tr>
              </thead>
              <tbody>
                {it.rcpts.map((r) => (
                  <tr key={addressText(r.address)}>
                    <th scope="row" class="mono">
                      {addressText(r.address)}
                    </th>
                    <td>
                      <Badge kind="muted">{t(RCPT_STATUS[r.status])}</Badge>
                    </td>
                    <td class="num">{r.attempts}</td>
                    <td class="break">{replyText(r.lastReply) || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
          <div class="buttons">
            <button
              type="button"
              disabled={action.busy}
              onClick={() =>
                action.run(async () => {
                  const n = await session.server.retry({ class: it.destination.class, domain: it.destination.domain })
                  notify(t('retry.startedFor', { count: n, domain: it.destination.domain }))
                  item.reload()
                })
              }
            >
              {t('detail.retryDomain', { domain: it.destination.domain })}
            </button>
            <a class="button" href={formatRoute({ view: 'queue', id: it.id, sub: explain ? null : 'explain' })}>
              {explain ? t('detail.hideExplain') : t('detail.explain')}
            </a>
            {it.quarantined ? (
              <ConfirmButton
                label={t('release')}
                confirm={t('release.confirm')}
                onConfirm={() =>
                  action.run(async () => {
                    await session.server.release(it.id)
                    notify(t('release.done'))
                    item.reload()
                  })
                }
              />
            ) : null}
            <ConfirmButton
              label={t('delete')}
              confirm={t('delete.confirm')}
              onConfirm={() =>
                action.run(async () => {
                  notify(removedText(await session.server.remove(it.id)))
                  navigate(formatRoute({ view: 'queue' }))
                })
              }
            />
          </div>
        </>
      )}
      {explain ? (
        <Card title={t('explain.title')}>
          <ErrorText error={why.error} />
          {why.data ? (
            <>
              <Table label={t('explain.decisions')}>
                <thead>
                  <tr>
                    <th scope="col">{t('explain.col.hook')}</th>
                    <th scope="col">{t('explain.col.plugin')}</th>
                    <th scope="col">{t('explain.col.decision')}</th>
                    <th scope="col">{ops('reason')}</th>
                    <th scope="col">{t('explain.col.reply')}</th>
                  </tr>
                </thead>
                <tbody>
                  {explainRows(why.data).map((d, i) => (
                    <tr key={i}>
                      <td>{d.hook}</td>
                      <td>{d.plugin}</td>
                      <td>{d.action}</td>
                      <td>{d.reason}</td>
                      <td class="break">{d.reply}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              {why.data.changes.length ? (
                <Table label={t('explain.changes')}>
                  <thead>
                    <tr>
                      <th scope="col">{t('explain.col.hook')}</th>
                      <th scope="col">{t('explain.col.plugin')}</th>
                      <th scope="col">{t('explain.col.change')}</th>
                      <th scope="col">{t('explain.col.before')}</th>
                      <th scope="col">{t('explain.col.after')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {why.data.changes.map((c) => (
                      <tr key={c.seq}>
                        <td>{c.hook}</td>
                        <td>{c.plugin}</td>
                        <td>
                          {c.op} {c.path}
                        </td>
                        <td class="mono break">{changeValue(c.before)}</td>
                        <td class="mono break">{changeValue(c.after)}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              ) : null}
            </>
          ) : why.loading ? (
            <Loading message={t('loading.explanation')} />
          ) : null}
        </Card>
      ) : null}
    </Page>
  )
}
