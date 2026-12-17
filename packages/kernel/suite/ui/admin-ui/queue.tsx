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
import { formatRoute } from '../../src/admin-ui/routes.ts'
import type { QueueFilter } from '../../src/admin-ui/server-api.ts'
import { formatBytes } from '../../src/admin-ui/validate.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Icon } from './icons.tsx'
import { Badge, Breadcrumb, Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const STATE_KIND = { ready: 'ok', deferred: 'warn', quarantined: 'error' } as const

export function Queue(): JSX.Element {
  const { session, now, notify } = useApp()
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
  const t = now()
  return (
    <Page
      title="Queue"
      actions={
        <>
          <button type="button" onClick={list.reload}>
            <Icon name="refresh" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                const n = await session.server.retry(filter)
                notify(`Retrying ${n} item${n === 1 ? '' : 's'} now`)
                list.reload()
              })
            }
          >
            Retry matching now
          </button>
        </>
      }
    >
      <search aria-label="Queue filter">
        <form class="toolbar" onSubmit={apply}>
          <label>
            State
            <select name="state">
              <option value="">Any</option>
              <option value="ready">Ready</option>
              <option value="deferred">Deferred</option>
              <option value="leased">Being delivered</option>
              <option value="quarantined">Quarantined</option>
            </select>
          </label>
          <label>
            Class
            <select name="class">
              <option value="">Any</option>
              <option value="remote">remote</option>
              <option value="local">local</option>
              <option value="dsn">dsn</option>
              <option value="report">report</option>
            </select>
          </label>
          <label>
            Recipient domain
            <input name="domain" autocomplete="off" />
          </label>
          <label>
            Sender
            <input name="from" autocomplete="off" />
          </label>
          <label>
            Recipient
            <input name="rcpt" autocomplete="off" />
          </label>
          <label>
            Older than (minutes)
            <input name="olderThanMinutes" inputMode="numeric" size={5} />
          </label>
          <button type="submit">Filter</button>
        </form>
      </search>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        list.error ? null : (
          <Loading what="the queue" />
        )
      ) : list.data.items.length === 0 ? (
        <EmptyState icon="queue" title="The queue has no matching items." />
      ) : (
        <Table label="Queue items">
          <thead>
            <tr>
              <th scope="col">From</th>
              <th scope="col">To</th>
              <th scope="col">Destination</th>
              <th scope="col">State</th>
              <th scope="col" class="num">
                Attempts
              </th>
              <th scope="col">Next attempt</th>
              <th scope="col">Last error</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.items.map((it) => {
              const state = itemState(it, t)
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
                    <Badge kind={STATE_KIND[state]}>{state}</Badge>
                  </td>
                  <td class="num">{it.attempts}</td>
                  <td class="tnum">{state === 'deferred' ? relativeTime(it.nextAttemptAt, t) : '—'}</td>
                  <td class="break">{lastError(it)}</td>
                  <td>
                    <div class="actions">
                      <ConfirmButton
                        label="Delete"
                        confirm="Delete this message without a bounce?"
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
            Previous page
          </button>
        ) : null}
        {list.data?.cursor ? (
          <button type="button" onClick={() => setCursors([...cursors, list.data?.cursor as string])}>
            Next page
          </button>
        ) : null}
      </div>
    </Page>
  )
}

export function QueueDetail({ id, explain }: { id: string; explain: boolean }): JSX.Element {
  const { session, navigate, notify, now } = useApp()
  const item = useLoad(() => session.server.item(id), [id])
  const why = useLoad(() => (explain ? session.server.explain(id) : Promise.resolve(null)), [id, explain])
  const action = useAction()
  const it = item.data
  const t = now()
  return (
    <Page title="Queue item">
      <div class="subbar">
        <Breadcrumb parent="Queue" href={formatRoute({ view: 'queue' })} label="← Queue" current={id} mono />
      </div>
      <ErrorText error={item.error ?? action.error} />
      {it === undefined ? (
        item.error ? null : (
          <Loading what="the item" />
        )
      ) : (
        <>
          <Card title="Message">
            <dl class="fields">
              <dt>Queue id</dt>
              <dd class="mono">{it.id}</dd>
              <dt>Trace id</dt>
              <dd class="mono">{it.traceId}</dd>
              <dt>From</dt>
              <dd class="mono">{addressText(it.mailFrom)}</dd>
              <dt>Destination</dt>
              <dd class="mono">
                {it.destination.class} → {it.destination.domain} ({it.destination.transport}
                {it.destination.relay ? ` via ${it.destination.relay.host}:${it.destination.relay.port}` : ''})
              </dd>
              <dt>State</dt>
              <dd>
                <Badge kind={STATE_KIND[itemState(it, t)]}>{itemState(it, t)}</Badge>
                {it.quarantined ? ` ${it.quarantined.reason}` : ''}
              </dd>
              <dt>Size</dt>
              <dd class="tnum">{formatBytes(it.size)}</dd>
              <dt>Queued</dt>
              <dd class="tnum">
                {formatTime(it.queuedAt)} ({relativeTime(it.queuedAt, t)})
              </dd>
              <dt>Attempts</dt>
              <dd class="tnum">{it.attempts}</dd>
              <dt>Next attempt</dt>
              <dd class="tnum">{formatTime(it.nextAttemptAt)}</dd>
              <dt>Received from</dt>
              <dd class="mono">{it.origin.remoteIp ?? '—'}</dd>
            </dl>
          </Card>
          <Card title="Recipients">
            <Table label="Recipients">
              <thead>
                <tr>
                  <th scope="col">Recipient</th>
                  <th scope="col">Status</th>
                  <th scope="col">Attempts</th>
                  <th scope="col">Last reply</th>
                </tr>
              </thead>
              <tbody>
                {it.rcpts.map((r) => (
                  <tr key={addressText(r.address)}>
                    <th scope="row" class="mono">
                      {addressText(r.address)}
                    </th>
                    <td>
                      <Badge kind="muted">{r.status}</Badge>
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
                  notify(`Retrying ${n} item${n === 1 ? '' : 's'} for ${it.destination.domain} now`)
                  item.reload()
                })
              }
            >
              Retry {it.destination.domain} now
            </button>
            <a class="button" href={formatRoute({ view: 'queue', id: it.id, sub: explain ? null : 'explain' })}>
              {explain ? 'Hide explanation' : 'Explain'}
            </a>
            <ConfirmButton
              label="Delete"
              confirm="Delete this message without a bounce?"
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
        <Card title="Explanation">
          <ErrorText error={why.error} />
          {why.data ? (
            <>
              <Table label="Decisions">
                <thead>
                  <tr>
                    <th scope="col">Hook</th>
                    <th scope="col">Plugin</th>
                    <th scope="col">Decision</th>
                    <th scope="col">Reason</th>
                    <th scope="col">Reply</th>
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
                <Table label="Changes">
                  <thead>
                    <tr>
                      <th scope="col">Hook</th>
                      <th scope="col">Plugin</th>
                      <th scope="col">Change</th>
                      <th scope="col">Before</th>
                      <th scope="col">After</th>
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
            <Loading what="the explanation" />
          ) : null}
        </Card>
      ) : null}
    </Page>
  )
}
