import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { collator } from 'haraka/i18n'
import { kindsPage, type PrincipalKind } from '../../src/admin-ui/directory.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { readOnlyPrincipal } from '../../src/admin-ui/sharing.ts'
import { emailAddress } from '../../src/admin-ui/validate.ts'
import { KIND_BADGES, MoreButton, PrincipalTable } from './accounts.tsx'
import { adminAccounts } from './accounts.i18n.ts'
import { adminDirectory } from './directory.i18n.ts'
import { MailingList } from './mailing-list.tsx'
import { formValues, useAction, useApp, useLoad, usePaged } from './hooks.ts'
import { useLocale, useT } from './i18n.tsx'
import { Badge, Breadcrumb, Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

export function Groups(): JSX.Element {
  const { session, navigate, notify, todo } = useApp()
  const t = useT(adminDirectory)
  const locale = useLocale()
  const [heldOnly, setHeldOnly] = useState(false)
  const list = usePaged((after) => kindsPage(session.directory.principals, ['group', 'list'], 500, after), [session])
  const create = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  const submit = (e: Event) => {
    const f = formValues(e)
    const name = emailAddress(f.name ?? '')
    setProblem(name === null ? t('groups.problem.address') : null)
    if (name === null) return
    void create.run(async () => {
      const p = await session.directory.createPrincipal({
        kind: (f.kind ?? 'group') as PrincipalKind,
        name,
        emails: [name],
        ...(f.displayName ? { displayName: f.displayName } : {}),
      })
      notify(t('groups.created', { name: p.name }))
      navigate(formatRoute({ view: 'groups', id: p.id }))
    })
  }
  const held = new Map(todo?.heldLists.map((l) => [l.list, l.held]))
  const items = list.data?.toSorted((a, b) => collator(locale).compare(a.name, b.name))
  const heldTotal = todo?.lists ?? 0
  return (
    <Page
      title={t('groups.title')}
      actions={
        heldTotal > 0 ? (
          <button type="button" class="small" aria-pressed={heldOnly} onClick={() => setHeldOnly(!heldOnly)}>
            {t('groups.held', { count: heldTotal })}
          </button>
        ) : null
      }
    >
      <p class="muted">{t('groups.intro')}</p>
      <ErrorText error={list.error} />
      {items === undefined ? (
        <Loading message={t('groups.loading')} />
      ) : (
        <PrincipalTable
          items={heldOnly ? items.filter((p) => (held.get(p.id) ?? 0) > 0) : items}
          view="groups"
          held={held}
        />
      )}
      <MoreButton list={list} />
      <Card title={t('groups.form.title')}>
        <form class="form" onSubmit={submit}>
          <label>
            {t('groups.form.kind')}
            <select name="kind">
              <option value="group">{t('groups.form.group')}</option>
              <option value="list">{t('groups.form.list')}</option>
            </select>
          </label>
          <label>
            {t('groups.form.address')}
            <input name="name" type="email" required autocomplete="off" />
          </label>
          <label>
            {t('groups.form.displayName')}
            <input name="displayName" autocomplete="off" />
          </label>
          <ErrorText error={problem ?? create.error} />
          <button class="primary" type="submit" disabled={create.busy}>
            {t('groups.form.submit')}
          </button>
        </form>
      </Card>
    </Page>
  )
}

const DELETE_LABELS = {
  individual: 'group.delete.individual',
  group: 'group.delete.group',
  list: 'group.delete.list',
  shared: 'group.delete.shared',
  resource: 'group.delete.resource',
  domain: 'group.delete.domain',
  tenant: 'group.delete.tenant',
} as const satisfies Record<PrincipalKind, string>

/** `held`: opened on the list's moderation queue (`#/groups/<list>/held`). */
export function GroupDetail({ id, held }: { id: string; held: boolean }): JSX.Element {
  const { session, navigate, notify, access, todo } = useApp()
  const t = useT(adminDirectory)
  const kinds = useT(adminAccounts)
  const group = useLoad(async () => {
    const [g, members] = await Promise.all([session.directory.principal(id), session.directory.members(id)])
    return { g, members }
  }, [id])
  const action = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  if (group.data === undefined)
    return (
      <Page title={t('group.title')}>
        {group.error ? <ErrorText error={group.error} /> : <Loading message={t('group.loading')} />}
      </Page>
    )
  const { g, members } = group.data
  const readOnly = readOnlyPrincipal(g)
  const setMembers = (ids: readonly string[], message: string) =>
    action.run(async () => {
      await session.directory.updatePrincipal(g.id, { members: ids })
      notify(message)
      group.reload()
    })
  const add = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const address = emailAddress(formValues(e).member ?? '')
    if (address === null) return setProblem(t('group.problem.member'))
    setProblem(null)
    void action.run(async () => {
      const found = await session.directory.findAddress(address)
      if (found === undefined) throw new Error(t('group.problem.notFound', { address }))
      if (g.members?.includes(found.id)) throw new Error(t('group.problem.already', { address }))
      await session.directory.updatePrincipal(g.id, { members: [...(g.members ?? []), found.id] })
      form.reset()
      notify(t('group.added', { name: found.name }))
      group.reload()
    })
  }
  return (
    <Page title={g.displayName ? `${g.displayName} <${g.name}>` : g.name}>
      <div class="subbar">
        <Breadcrumb
          parent={t('groups.title')}
          href={formatRoute({ view: 'groups' })}
          label={t('group.back')}
          current={g.name}
          mono
        />
        <Badge kind="muted">{kinds(KIND_BADGES[g.kind])}</Badge>
      </div>
      <HeldLink id={g.id} count={todo?.heldLists.find((l) => l.list === g.id)?.held ?? 0} />
      <Card title={t('group.members')}>
        <ErrorText error={problem ?? action.error} />
        {members.length === 0 ? (
          <EmptyState icon="groups" inline title={t('group.members.empty')} />
        ) : (
          <Table label={t('group.members')}>
            <thead>
              <tr>
                <th scope="col">{t('group.col.member')}</th>
                <th scope="col">{t('group.col.kind')}</th>
                {readOnly ? null : <th scope="col">{t('actions')}</th>}
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.id}>
                  <th scope="row" class="mono">
                    {m.name}
                  </th>
                  <td>{m.kind ? <Badge kind="muted">{kinds(KIND_BADGES[m.kind])}</Badge> : ''}</td>
                  {readOnly ? null : (
                    <td>
                      <div class="actions">
                        <button
                          type="button"
                          class="small"
                          aria-label={t('group.remove.aria', { name: m.name })}
                          onClick={() =>
                            setMembers(
                              (g.members ?? []).filter((x) => x !== m.id),
                              t('group.removed', { name: m.name }),
                            )
                          }
                        >
                          {t('group.remove')}
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {readOnly ? null : (
          <form class="inline" onSubmit={add}>
            <label>
              {t('group.add.address')}
              <input name="member" type="email" required autocomplete="off" />
            </label>
            <button type="submit" disabled={action.busy}>
              {t('group.add.submit')}
            </button>
          </form>
        )}
      </Card>
      {g.kind === 'list' && access.operator ? <MailingList id={g.id} showHeld={held} /> : null}
      {readOnly ? null : (
        <Card title={t('delete')}>
          <ConfirmButton
            label={t(DELETE_LABELS[g.kind])}
            confirm={t('group.delete.confirm', { name: g.name })}
            onConfirm={() =>
              action.run(async () => {
                await session.directory.deletePrincipal(g.id)
                notify(t('group.deleted', { name: g.name }))
                navigate(formatRoute({ view: 'groups' }))
              })
            }
          />
        </Card>
      )}
    </Page>
  )
}

/** At the top of a list's page, to its moderation queue further down. */
function HeldLink({ id, count }: { id: string; count: number }): JSX.Element | null {
  const t = useT(adminDirectory)
  if (count === 0) return null
  return (
    <a class="held-link" href={formatRoute({ view: 'groups', id, sub: 'held' })}>
      <span class="status-dot dot-error" aria-hidden="true" />
      {t('group.held', { count })}
    </a>
  )
}
