import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { ApiError } from '../../src/admin-ui/api.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import {
  type HeldPost as Held,
  type MailingList as List,
  type MailingListSettings,
  type SettingsProblem,
  settingsFromForm,
  settingsProblem,
} from '../../src/admin-ui/lists.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { emailAddress, formatBytes } from '../../src/admin-ui/validate.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Trans, useT } from './i18n.tsx'
import { adminMailingList } from './mailing-list.i18n.ts'
import { Badge, Breadcrumb, Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

/**
 * The mailing-list side of a list principal (the `lists` service): settings, subscribers and held posts. Without the
 * service the API answers 404 for every list, and the card says the service is missing.
 */
export function MailingList({ id, showHeld }: { id: string; showHeld: boolean }): JSX.Element | null {
  const t = useT(adminMailingList)
  const { session, notify, reloadStatus } = useApp()
  const loaded = useLoad(async (): Promise<List | null | 'no-service'> => {
    try {
      return await session.lists.list(id)
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return (await session.lists.running()) ? null : 'no-service'
      throw err
    }
  }, [id])
  const listAction = useAction()
  const heldAction = useAction()
  const subscriberAction = useAction()
  const settingsAction = useAction()
  const [addressProblem, setAddressProblem] = useState<string | null>(null)
  const queue = useRef<HTMLDivElement>(null)
  const ready = loaded.data !== undefined
  useEffect(() => {
    if (!showHeld || !ready) return
    // after the shell's own focus on the page title, which runs in the same flush on a navigation
    const frame = requestAnimationFrame(() => queue.current?.scrollIntoView({ block: 'start' }))
    return () => cancelAnimationFrame(frame)
  }, [showHeld, ready])
  // a decision on a held post, or the end of the list, changes the shell's to-do count
  const run = (action: ReturnType<typeof useAction>, message: string, fn: () => Promise<unknown>) =>
    action.run(async () => {
      await fn()
      notify(message)
      loaded.reload()
      reloadStatus()
    })
  if (loaded.data === undefined)
    return loaded.error ? <ErrorText error={loaded.error} /> : <Loading message={t('loading.list')} />
  if (loaded.data === 'no-service')
    return (
      <Card title={t('card.list')}>
        <p class="muted">
          <Trans ns={adminMailingList} k="noService" slots={{ service: <code>lists</code> }} />
        </p>
      </Card>
    )
  if (loaded.data === null)
    return (
      <Card title={t('card.list')}>
        <p class="muted">{t('plain.intro')}</p>
        <ErrorText error={listAction.error} />
        <button
          type="button"
          class="primary"
          onClick={() => run(listAction, t('plain.on'), () => session.lists.put(id, {}))}
        >
          {t('plain.make')}
        </button>
      </Card>
    )
  const { settings, members, subscribers, held, homepage } = loaded.data
  const problemText = (p: SettingsProblem): string => {
    switch (p.kind) {
      case 'size':
        return t('problem.size', { min: formatBytes(p.min), max: formatBytes(p.max) })
      case 'text':
        return t('problem.text', { field: t(`settings.${p.field}`), count: p.max })
      case 'address':
        return t('problem.address', { field: t(`settings.${p.field}`), address: p.address })
      case 'addresses':
        return t('problem.addresses', { field: t(`settings.${p.field}`), count: p.max })
    }
  }
  const save = (e: Event) =>
    void run(settingsAction, t('saved'), () =>
      session.lists.put(id, settingsFromForm(formValues(e))).catch((err: unknown) => {
        const problem = settingsProblem(err)
        throw problem ? new Error(problemText(problem)) : err
      }),
    )
  const add = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const address = emailAddress(formValues(e).address ?? '')
    setAddressProblem(address === null ? t('subscribers.problem.address') : null)
    if (address === null) return
    void run(subscriberAction, t('subscribers.subscribed', { address }), async () => {
      await session.lists.setSubscriber(id, address, 'active')
      form.reset()
    })
  }
  return (
    <>
      <div class="held-queue" ref={queue}>
        <Card title={t('held.title')}>
          {held.length === 0 ? (
            <EmptyState icon="groups" inline title={t('held.empty')} />
          ) : (
            <HeldQueue
              list={id}
              held={held}
              decide={(h, verb) =>
                run(heldAction, t(verb === 'approve' ? 'held.approved' : 'held.rejected'), () =>
                  session.lists.decide(id, h.id, verb),
                )
              }
            />
          )}
          <ErrorText error={heldAction.error} />
        </Card>
      </div>
      <Card title={t('subscribers.title')}>
        <p class="muted">{t('subscribers.intro', { count: members.length })}</p>
        <ErrorText error={addressProblem ?? subscriberAction.error} />
        {subscribers.length === 0 ? null : (
          <Table label={t('subscribers.title')}>
            <thead>
              <tr>
                <th scope="col">{t('field.address')}</th>
                <th scope="col">{t('subscribers.col.status')}</th>
                <th scope="col">{t('subscribers.col.bounces')}</th>
                <th scope="col">{t('col.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {subscribers.map((s) => (
                <tr key={s.address}>
                  <th scope="row" class="mono">
                    {s.address}
                  </th>
                  <td>
                    <Badge kind={s.status === 'active' ? 'ok' : 'muted'}>{t(SUBSCRIBER_STATUS[s.status])}</Badge>
                  </td>
                  <td>{s.bounces}</td>
                  <td>
                    <div class="actions">
                      {s.status === 'active' ? null : (
                        <button
                          type="button"
                          class="small"
                          onClick={() =>
                            run(subscriberAction, t('subscribers.subscribed', { address: s.address }), () =>
                              session.lists.setSubscriber(id, s.address, 'active'),
                            )
                          }
                        >
                          {t('subscribers.subscribe')}
                        </button>
                      )}
                      <button
                        type="button"
                        class="small"
                        aria-label={t('subscribers.removeLabel', { address: s.address })}
                        onClick={() =>
                          run(subscriberAction, t('subscribers.removed', { address: s.address }), () =>
                            session.lists.removeSubscriber(id, s.address),
                          )
                        }
                      >
                        {t('subscribers.remove')}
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
            {t('field.address')}
            <input name="address" type="email" required autocomplete="off" onInput={() => setAddressProblem(null)} />
          </label>
          <button type="submit" disabled={subscriberAction.busy}>
            {t('subscribers.subscribe')}
          </button>
        </form>
      </Card>
      <Card title={t('settings.title')}>
        {homepage === null ? null : (
          <p>
            <Trans
              ns={adminMailingList}
              k="settings.homepage"
              slots={{
                link: (
                  <a href={homepage} target="_blank" rel="noopener noreferrer">
                    {homepage}
                  </a>
                ),
              }}
            />
          </p>
        )}
        <SettingsForm
          key={JSON.stringify(settings)}
          settings={settings}
          onSubmit={save}
          busy={settingsAction.busy}
          error={settingsAction.error}
        />
      </Card>
      <Card title={t('stop.title')}>
        <ConfirmButton
          label={t('stop.button')}
          confirm={t('stop.confirm')}
          onConfirm={() => run(listAction, t('plain.off'), () => session.lists.remove(id))}
        />
        <ErrorText error={listAction.error} />
      </Card>
    </>
  )
}

const SUBSCRIBER_STATUS = {
  active: 'subscribers.status.active',
  unsubscribed: 'subscribers.status.unsubscribed',
  disabled: 'subscribers.status.disabled',
} as const

const sender = (h: Held): string => (h.senderName ? `${h.senderName} <${h.sender}>` : h.sender)
const subjectOf = (h: Held): string => h.subject.trim() || adminMailingList.t('held.noSubject')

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
  const t = useT(adminMailingList)
  const open = (h: Held) => formatRoute({ view: 'groups', id: list, sub: 'held', item: h.id })
  return (
    <>
      <div class="held-table">
        <Table label={t('held.table')}>
          <colgroup>
            <col class="held-col-from" />
            <col />
            <col class="held-col-received" />
            <col class="held-col-size" />
            <col class="held-col-actions" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">{t('field.from')}</th>
              <th scope="col">{t('field.subject')}</th>
              <th scope="col">{t('held.col.received')}</th>
              <th scope="col">{t('field.size')}</th>
              <th scope="col">{t('col.actions')}</th>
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
                      {t('held.approve')}
                    </button>
                    <button type="button" class="small" onClick={() => decide(h, 'reject')}>
                      {t('held.reject')}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      <ul class="held-cards" aria-label={t('held.table')}>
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
                {t('held.approve')}
              </button>
              <button type="button" onClick={() => decide(h, 'reject')}>
                {t('held.reject')}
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
  const t = useT(adminMailingList)
  const { session, navigate, notify } = useApp()
  const loaded = useLoad(() => session.lists.held(list, held), [list, held])
  const action = useAction()
  const decide = (verb: 'approve' | 'reject') =>
    action.run(async () => {
      await session.lists.decide(list, held, verb)
      notify(t(verb === 'approve' ? 'held.approved' : 'held.rejected'))
      navigate(formatRoute({ view: 'groups', id: list }))
    })
  const post = loaded.data
  return (
    <Page title={t('post.title')}>
      <div class="subbar">
        <Breadcrumb
          parent={t('post.breadcrumb')}
          href={formatRoute({ view: 'groups', id: list })}
          label={t('post.back')}
          current={post ? post.subject.trim() || t('held.noSubject') : held}
        />
      </div>
      <ErrorText error={loaded.error ?? action.error} />
      {post === undefined ? (
        loaded.error ? null : (
          <Loading message={t('loading.held')} />
        )
      ) : (
        <Card title={t('post.message')}>
          <dl class="fields">
            <dt>{t('field.from')}</dt>
            <dd>{post.from}</dd>
            <dt>{t('post.to')}</dt>
            <dd>{post.to}</dd>
            <dt>{t('field.subject')}</dt>
            <dd>{post.subject.trim() || t('held.noSubject')}</dd>
            <dt>{t('post.date')}</dt>
            <dd>{post.date}</dd>
            <dt>{t('field.size')}</dt>
            <dd class="tnum">{formatBytes(post.size)}</dd>
          </dl>
          {post.text === null ? (
            <p class="muted">{t('post.unavailable')}</p>
          ) : post.text ? (
            <pre class="message-body">{post.text}</pre>
          ) : null}
          {post.truncated ? <p class="muted">{t('post.truncated')}</p> : null}
          {post.attachments.length === 0 ? null : (
            <Table label={t('post.attachments')}>
              <thead>
                <tr>
                  <th scope="col">{t('post.attachment.name')}</th>
                  <th scope="col">{t('post.attachment.type')}</th>
                  <th scope="col" class="num">
                    {t('field.size')}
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
              {t('held.approve')}
            </button>
            <button type="button" disabled={action.busy} onClick={() => decide('reject')}>
              {t('held.reject')}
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
  error,
}: {
  settings: MailingListSettings
  onSubmit: (e: Event) => void
  busy: boolean
  error: string | null
}): JSX.Element {
  const t = useT(adminMailingList)
  return (
    <form class="form" onSubmit={onSubmit}>
      <label>
        {t('settings.post')}
        <select name="post">
          <option value="members" selected={s.post === 'members'}>
            {t('settings.post.members')}
          </option>
          <option value="anyone" selected={s.post === 'anyone'}>
            {t('settings.post.anyone')}
          </option>
          <option value="moderated" selected={s.post === 'moderated'}>
            {t('settings.post.moderated')}
          </option>
        </select>
      </label>
      <label>
        {t('settings.replyTo')}
        <select name="replyTo">
          <option value="list" selected={s.replyTo === 'list'}>
            {t('settings.replyTo.list')}
          </option>
          <option value="sender" selected={s.replyTo === 'sender'}>
            {t('settings.replyTo.sender')}
          </option>
        </select>
      </label>
      <label>
        {t('settings.subscription')}
        <select name="subscription">
          <option value="open" selected={s.subscription === 'open'}>
            {t('settings.subscription.open')}
          </option>
          <option value="closed" selected={s.subscription === 'closed'}>
            {t('settings.subscription.closed')}
          </option>
        </select>
      </label>
      <label>
        {t('settings.subjectPrefix')}
        <input name="subjectPrefix" defaultValue={s.subjectPrefix} maxLength={64} autocomplete="off" />
      </label>
      <label>
        {t('settings.description')}
        <input name="description" defaultValue={s.description} maxLength={200} autocomplete="off" />
      </label>
      <label>
        {t('settings.maxSize')}
        <input name="maxSizeMb" type="number" min="0.001" step="any" defaultValue={String(s.maxSize / 1024 / 1024)} />
      </label>
      <label>
        {t('settings.owners')}
        <textarea name="owners" rows={2} defaultValue={s.owners.join('\n')} />
      </label>
      <label>
        {t('settings.moderators')}
        <textarea name="moderators" rows={2} defaultValue={s.moderators.join('\n')} />
      </label>
      <label class="check">
        <input name="archive" type="checkbox" defaultChecked={s.archive} /> {t('settings.archive')}
      </label>
      <label>
        {t('settings.archiveAccess')}
        <select name="archiveAccess">
          <option value="off" selected={s.archiveAccess === 'off'}>
            {t('settings.archiveAccess.off')}
          </option>
          <option value="members" selected={s.archiveAccess === 'members'}>
            {t('settings.archiveAccess.members')}
          </option>
          <option value="public" selected={s.archiveAccess === 'public'}>
            {t('settings.archiveAccess.public')}
          </option>
        </select>
      </label>
      <label>
        {t('settings.language')}
        <select name="language">
          <option value="" selected={s.language === ''}>
            {t('settings.language.default')}
          </option>
          <option value="en" selected={s.language === 'en'}>
            {t('settings.language.en')}
          </option>
          <option value="fr-CA" selected={s.language === 'fr-CA'}>
            {t('settings.language.fr-CA')}
          </option>
        </select>
      </label>
      <ErrorText error={error} />
      <button class="primary" type="submit" disabled={busy}>
        {t('settings.save')}
      </button>
    </form>
  )
}
