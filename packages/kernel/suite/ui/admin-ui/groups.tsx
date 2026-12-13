import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import type { Principal, PrincipalKind } from '../../src/admin-ui/directory.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { readOnlyPrincipal } from '../../src/admin-ui/sharing.ts'
import { emailAddress } from '../../src/admin-ui/validate.ts'
import { PrincipalTable } from './accounts.tsx'
import { MailingList } from './mailing-list.tsx'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Badge, Breadcrumb, Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

export function Groups(): JSX.Element {
  const { session, access, navigate, notify } = useApp()
  const [heldOnly, setHeldOnly] = useState(false)
  const list = useLoad(async () => {
    const [groups, lists, held] = await Promise.all([
      session.directory.principals({ kind: 'group', limit: 500 }),
      session.directory.principals({ kind: 'list', limit: 500 }),
      // the lists API is the operator's; without its counts the groups still show
      access.operator ? session.lists.heldCounts().catch(() => null) : Promise.resolve(null),
    ])
    return {
      items: [...groups.items, ...lists.items].sort((a, b) => a.name.localeCompare(b.name)),
      held: held ?? new Map<string, number>(),
    }
  }, [access, session])
  const create = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  const submit = (e: Event) => {
    const f = formValues(e)
    const name = emailAddress(f.name ?? '')
    setProblem(name === null ? 'The address is not a valid email address.' : null)
    if (name === null) return
    void create.run(async () => {
      const p = await session.directory.createPrincipal({
        kind: (f.kind ?? 'group') as PrincipalKind,
        name,
        emails: [name],
        ...(f.displayName ? { displayName: f.displayName } : {}),
      })
      notify(`Created ${p.name}`)
      navigate(formatRoute({ view: 'groups', id: p.id }))
    })
  }
  const data = list.data
  const heldTotal = data === undefined ? 0 : [...data.held.values()].reduce((sum, n) => sum + n, 0)
  return (
    <Page
      title="Groups & lists"
      actions={
        heldTotal > 0 ? (
          <button type="button" class="small" aria-pressed={heldOnly} onClick={() => setHeldOnly(!heldOnly)}>
            Held: {heldTotal}
          </button>
        ) : null
      }
    >
      <p class="muted">
        A group shares its members' permissions and delivers to all of them; a list delivers to its members, and as a
        mailing list adds List headers, subscriptions, moderation and bounce handling.
      </p>
      <ErrorText error={list.error} />
      {data === undefined ? (
        <Loading what="groups" />
      ) : (
        <PrincipalTable
          items={heldOnly ? data.items.filter((p) => (data.held.get(p.id) ?? 0) > 0) : data.items}
          view="groups"
          held={data.held}
        />
      )}
      <Card title="New group or list">
        <form class="form" onSubmit={submit}>
          <label>
            Kind
            <select name="kind">
              <option value="group">Group</option>
              <option value="list">Mailing list</option>
            </select>
          </label>
          <label>
            Address
            <input name="name" type="email" required autocomplete="off" />
          </label>
          <label>
            Display name
            <input name="displayName" autocomplete="off" />
          </label>
          <ErrorText error={problem ?? create.error} />
          <button class="primary" type="submit" disabled={create.busy}>
            Create
          </button>
        </form>
      </Card>
    </Page>
  )
}

export function GroupDetail({ id }: { id: string }): JSX.Element {
  const { session, navigate, notify, access } = useApp()
  const group = useLoad(async () => {
    const g = await session.directory.principal(id)
    const members = await Promise.all(
      (g.members ?? []).map((m) => session.directory.principal(m).catch(() => ({ id: m, name: m }) as Principal)),
    )
    return { g, members }
  }, [id])
  const action = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  if (group.data === undefined)
    return <Page title="Group">{group.error ? <ErrorText error={group.error} /> : <Loading what="group" />}</Page>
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
    if (address === null) return setProblem('Enter the member’s email address.')
    setProblem(null)
    void action.run(async () => {
      const found = (await session.directory.principals({ search: address, limit: 50 })).items.find(
        (p) =>
          p.name.toLowerCase() === address.toLowerCase() ||
          p.emails.some((m) => m.toLowerCase() === address.toLowerCase()),
      )
      if (found === undefined) throw new Error(`No account has the address ${address}.`)
      if (g.members?.includes(found.id)) throw new Error(`${address} is already a member.`)
      await session.directory.updatePrincipal(g.id, { members: [...(g.members ?? []), found.id] })
      form.reset()
      notify(`Added ${found.name}`)
      group.reload()
    })
  }
  return (
    <Page title={g.displayName ? `${g.displayName} <${g.name}>` : g.name}>
      <div class="subbar">
        <Breadcrumb
          parent="Groups & lists"
          href={formatRoute({ view: 'groups' })}
          label="← All groups and lists"
          current={g.name}
          mono
        />
        <Badge kind="muted">{g.kind}</Badge>
      </div>
      <Card title="Members">
        <ErrorText error={problem ?? action.error} />
        {members.length === 0 ? (
          <EmptyState icon="groups" inline title="No members yet." />
        ) : (
          <Table label="Members">
            <thead>
              <tr>
                <th scope="col">Member</th>
                <th scope="col">Kind</th>
                {readOnly ? null : <th scope="col">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.id}>
                  <th scope="row" class="mono">
                    {m.name}
                  </th>
                  <td>{m.kind ? <Badge kind="muted">{m.kind}</Badge> : ''}</td>
                  {readOnly ? null : (
                    <td class="actions">
                      <button
                        type="button"
                        class="small"
                        aria-label={`Remove ${m.name}`}
                        onClick={() =>
                          setMembers(
                            (g.members ?? []).filter((x) => x !== m.id),
                            `Removed ${m.name}`,
                          )
                        }
                      >
                        Remove
                      </button>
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
              Add member by address
              <input name="member" type="email" required autocomplete="off" />
            </label>
            <button type="submit" disabled={action.busy}>
              Add member
            </button>
          </form>
        )}
      </Card>
      {g.kind === 'list' && access.operator ? <MailingList id={g.id} /> : null}
      {readOnly ? null : (
        <Card title="Delete">
          <ConfirmButton
            label={`Delete ${g.kind}`}
            confirm={`Delete ${g.name}?`}
            onConfirm={() =>
              action.run(async () => {
                await session.directory.deletePrincipal(g.id)
                notify(`Deleted ${g.name}`)
                navigate(formatRoute({ view: 'groups' }))
              })
            }
          />
        </Card>
      )}
    </Page>
  )
}
