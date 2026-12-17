import type { JSX } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { ApiError } from '../../src/admin-ui/api.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import {
  type HeldPost as Held,
  type MailingList as List,
  type MailingListSettings,
  settingsFromForm,
} from '../../src/admin-ui/lists.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { emailAddress, formatBytes } from '../../src/admin-ui/validate.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Badge, Breadcrumb, Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

/**
 * The mailing-list side of a list principal (the `lists` service): settings, subscribers and held posts. Without the
 * service the API answers 404 for every list, and the card says the service is missing.
 */
export function MailingList({ id, showHeld }: { id: string; showHeld: boolean }): JSX.Element | null {
  const { session, notify, reloadStatus } = useApp()
  const loaded = useLoad(async (): Promise<List | null | 'no service'> => {
    try {
      return await session.lists.list(id)
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return (await session.lists.running()) ? null : 'no service'
      throw err
    }
  }, [id])
  const action = useAction()
  const queue = useRef<HTMLDivElement>(null)
  const ready = loaded.data !== undefined
  useEffect(() => {
    if (!showHeld || !ready) return
    // after the shell's own focus on the page title, which runs in the same flush on a navigation
    const frame = requestAnimationFrame(() => queue.current?.scrollIntoView({ block: 'start' }))
    return () => cancelAnimationFrame(frame)
  }, [showHeld, ready])
  // a decision on a held post, or the end of the list, changes the shell's to-do count
  const run = (message: string, fn: () => Promise<unknown>) =>
    action.run(async () => {
      await fn()
      notify(message)
      loaded.reload()
      reloadStatus()
    })
  if (loaded.data === undefined)
    return loaded.error ? <ErrorText error={loaded.error} /> : <Loading what="mailing list" />
  if (loaded.data === 'no service')
    return (
      <Card title="Mailing list">
        <p class="muted">
          Mailing lists need the <code>lists</code> service in config/services.
        </p>
      </Card>
    )
  if (loaded.data === null)
    return (
      <Card title="Mailing list">
        <p class="muted">
          Posts to this list go to its members as they are. As a mailing list it adds List headers and one-click
          unsubscribe, takes subscriptions and holds posts for moderation.
        </p>
        <ErrorText error={action.error} />
        <button type="button" class="primary" onClick={() => run('Mailing list on', () => session.lists.put(id, {}))}>
          Make it a mailing list
        </button>
      </Card>
    )
  const { settings, members, subscribers, held, homepage } = loaded.data
  const save = (e: Event) => void run('Saved', () => session.lists.put(id, settingsFromForm(formValues(e))))
  const add = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const address = emailAddress(formValues(e).address ?? '')
    if (address === null) return
    void run(`Subscribed ${address}`, async () => {
      await session.lists.setSubscriber(id, address, 'active')
      form.reset()
    })
  }
  return (
    <>
      <div class="held-queue" ref={queue}>
        <Card title="Held for moderation">
          {held.length === 0 ? (
            <EmptyState icon="groups" inline title="No held posts." />
          ) : (
            <HeldQueue
              list={id}
              held={held}
              decide={(h, verb) =>
                run(verb === 'approve' ? 'Approved' : 'Rejected', () => session.lists.decide(id, h.id, verb))
              }
            />
          )}
        </Card>
      </div>
      <Card title="Subscribers">
        <p class="muted">
          Members above get posts too ({members.length}). A member who unsubscribes, or whose mail bounces, is listed
          here.
        </p>
        <ErrorText error={action.error} />
        {subscribers.length === 0 ? null : (
          <Table label="Subscribers">
            <thead>
              <tr>
                <th scope="col">Address</th>
                <th scope="col">Status</th>
                <th scope="col">Bounces</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {subscribers.map((s) => (
                <tr key={s.address}>
                  <th scope="row" class="mono">
                    {s.address}
                  </th>
                  <td>
                    <Badge kind={s.status === 'active' ? 'ok' : 'muted'}>{s.status}</Badge>
                  </td>
                  <td>{s.bounces}</td>
                  <td>
                    <div class="actions">
                      {s.status === 'active' ? null : (
                        <button
                          type="button"
                          class="small"
                          onClick={() =>
                            run(`Subscribed ${s.address}`, () => session.lists.setSubscriber(id, s.address, 'active'))
                          }
                        >
                          Subscribe
                        </button>
                      )}
                      <button
                        type="button"
                        class="small"
                        aria-label={`Remove ${s.address}`}
                        onClick={() => run(`Removed ${s.address}`, () => session.lists.removeSubscriber(id, s.address))}
                      >
                        Remove
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        <form class="inline" onSubmit={add}>
          <label>
            Address
            <input name="address" type="email" required autocomplete="off" />
          </label>
          <button type="submit" disabled={action.busy}>
            Subscribe
          </button>
        </form>
      </Card>
      <Card title="Mailing list settings">
        {homepage === null ? null : (
          <p>
            Public homepage:{' '}
            <a href={homepage} target="_blank" rel="noopener noreferrer">
              {homepage}
            </a>
          </p>
        )}
        <SettingsForm key={JSON.stringify(settings)} settings={settings} onSubmit={save} busy={action.busy} />
      </Card>
      <Card title="Stop being a mailing list">
        <ConfirmButton
          label="Back to a plain list"
          confirm="Drop the subscribers and held posts, and deliver posts to the members as they are?"
          onConfirm={() => run('Mailing list off', () => session.lists.remove(id))}
        />
      </Card>
    </>
  )
}

const sender = (h: Held): string => (h.senderName ? `${h.senderName} <${h.sender}>` : h.sender)
const subjectOf = (h: Held): string => h.subject.trim() || '(no subject)'

/** The held posts: a table where it fits, a card each on a phone (styles.css shows one of the two). */
function HeldQueue({
  list,
  held,
  decide,
}: {
  list: string
  held: readonly Held[]
  decide: (h: Held, verb: 'approve' | 'reject') => void
}): JSX.Element {
  const open = (h: Held) => formatRoute({ view: 'groups', id: list, sub: 'held', item: h.id })
  return (
    <>
      <div class="held-table">
        <Table label="Held posts">
          <colgroup>
            <col class="held-col-from" />
            <col />
            <col class="held-col-received" />
            <col class="held-col-size" />
            <col class="held-col-actions" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">From</th>
              <th scope="col">Subject</th>
              <th scope="col">Received</th>
              <th scope="col">Size</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {held.map((h) => (
              <tr key={h.id}>
                <th scope="row" class="held-from" title={sender(h)}>
                  {h.senderName ? `${h.senderName} ` : ''}
                  <span class="mono">{h.senderName ? `<${h.sender}>` : h.sender}</span>
                </th>
                <td class="break">
                  <a href={open(h)}>{subjectOf(h)}</a>
                </td>
                <td class="tnum held-received">{formatTime(h.receivedAt)}</td>
                <td class="tnum">{formatBytes(h.size)}</td>
                <td>
                  <div class="actions">
                    <button type="button" class="small" onClick={() => decide(h, 'approve')}>
                      Approve
                    </button>
                    <button type="button" class="small" onClick={() => decide(h, 'reject')}>
                      Reject
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      <ul class="held-cards" aria-label="Held posts">
        {held.map((h) => (
          <li key={h.id} class="held-card">
            <p class="held-card-from">
              {h.senderName ? <span class="held-card-name">{h.senderName}</span> : null}
              <span class="mono">{h.sender}</span>
            </p>
            <a class="held-card-subject" href={open(h)}>
              {subjectOf(h)}
            </a>
            <p class="held-card-meta muted">
              <time dateTime={new Date(h.receivedAt).toISOString()}>{formatTime(h.receivedAt)}</time>
              {' · '}
              <span class="tnum">{formatBytes(h.size)}</span>
            </p>
            <div class="held-card-actions">
              <button type="button" onClick={() => decide(h, 'approve')}>
                Approve
              </button>
              <button type="button" onClick={() => decide(h, 'reject')}>
                Reject
              </button>
            </div>
          </li>
        ))}
      </ul>
    </>
  )
}

/** A held post opened to read (`#/groups/<list>/held/<post>`), with the list's decisions. */
export function HeldPost({ list, held }: { list: string; held: string }): JSX.Element {
  const { session, navigate, notify } = useApp()
  const loaded = useLoad(() => session.lists.held(list, held), [list, held])
  const action = useAction()
  const decide = (verb: 'approve' | 'reject') =>
    action.run(async () => {
      await session.lists.decide(list, held, verb)
      notify(verb === 'approve' ? 'Approved' : 'Rejected')
      navigate(formatRoute({ view: 'groups', id: list }))
    })
  const post = loaded.data
  return (
    <Page title="Held post">
      <div class="subbar">
        <Breadcrumb
          parent="Held posts"
          href={formatRoute({ view: 'groups', id: list })}
          label="← Back to the held posts"
          current={post ? post.subject.trim() || '(no subject)' : held}
        />
      </div>
      <ErrorText error={loaded.error ?? action.error} />
      {post === undefined ? (
        loaded.error ? null : (
          <Loading what="the held post" />
        )
      ) : (
        <Card title="Message">
          <dl class="fields">
            <dt>From</dt>
            <dd>{post.from}</dd>
            <dt>To</dt>
            <dd>{post.to}</dd>
            <dt>Subject</dt>
            <dd>{post.subject.trim() || '(no subject)'}</dd>
            <dt>Date</dt>
            <dd>{post.date}</dd>
            <dt>Size</dt>
            <dd class="tnum">{formatBytes(post.size)}</dd>
          </dl>
          {post.text === null ? (
            <p class="muted">Message unavailable</p>
          ) : post.text ? (
            <pre class="message-body">{post.text}</pre>
          ) : null}
          {post.truncated ? <p class="muted">Message truncated.</p> : null}
          {post.attachments.length === 0 ? null : (
            <Table label="Attachments">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Type</th>
                  <th scope="col" class="num">
                    Size
                  </th>
                </tr>
              </thead>
              <tbody>
                {post.attachments.map((a, i) => (
                  <tr key={`${a.name ?? ''}-${i}`}>
                    <td class="break">{a.name ?? '—'}</td>
                    <td class="mono">{a.type}</td>
                    <td class="num">{formatBytes(a.size)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <div class="buttons">
            <button type="button" disabled={action.busy} onClick={() => decide('approve')}>
              Approve
            </button>
            <button type="button" disabled={action.busy} onClick={() => decide('reject')}>
              Reject
            </button>
          </div>
        </Card>
      )}
    </Page>
  )
}

function SettingsForm({
  settings: s,
  onSubmit,
  busy,
}: {
  settings: MailingListSettings
  onSubmit: (e: Event) => void
  busy: boolean
}): JSX.Element {
  return (
    <form class="form" onSubmit={onSubmit}>
      <label>
        Who may post
        <select name="post">
          <option value="members" selected={s.post === 'members'}>
            Members (others are held)
          </option>
          <option value="anyone" selected={s.post === 'anyone'}>
            Anyone
          </option>
          <option value="moderated" selected={s.post === 'moderated'}>
            Moderated (every post is held)
          </option>
        </select>
      </label>
      <label>
        Replies go to
        <select name="replyTo">
          <option value="list" selected={s.replyTo === 'list'}>
            The list
          </option>
          <option value="sender" selected={s.replyTo === 'sender'}>
            The author
          </option>
        </select>
      </label>
      <label>
        Subscription
        <select name="subscription">
          <option value="open" selected={s.subscription === 'open'}>
            Open (confirmed by mail)
          </option>
          <option value="closed" selected={s.subscription === 'closed'}>
            Closed (owners add members)
          </option>
        </select>
      </label>
      <label>
        Subject prefix
        <input name="subjectPrefix" defaultValue={s.subjectPrefix} maxLength={64} autocomplete="off" />
      </label>
      <label>
        Description
        <input name="description" defaultValue={s.description} maxLength={200} autocomplete="off" />
      </label>
      <label>
        Largest post (MB)
        <input name="maxSizeMb" type="number" min="0.001" step="any" defaultValue={String(s.maxSize / 1024 / 1024)} />
      </label>
      <label>
        Owners
        <textarea name="owners" rows={2} defaultValue={s.owners.join('\n')} />
      </label>
      <label>
        Moderators
        <textarea name="moderators" rows={2} defaultValue={s.moderators.join('\n')} />
      </label>
      <label class="check">
        <input name="archive" type="checkbox" defaultChecked={s.archive} /> Archive posts
      </label>
      <label>
        Web archive
        <select name="archiveAccess">
          <option value="off" selected={s.archiveAccess === 'off'}>
            Off
          </option>
          <option value="members" selected={s.archiveAccess === 'members'}>
            Members only (signed in)
          </option>
          <option value="public" selected={s.archiveAccess === 'public'}>
            Public, with a homepage
          </option>
        </select>
      </label>
      <button class="primary" type="submit" disabled={busy}>
        Save
      </button>
    </form>
  )
}
