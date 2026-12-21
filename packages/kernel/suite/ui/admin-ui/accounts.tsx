import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import type {
  Credential,
  CreatedAppPassword,
  MaskedEmail,
  MaskedState,
  Principal,
  PrincipalInput,
  PrincipalKind,
  Quota,
  Role,
} from '../../src/admin-ui/directory.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import { heldPostsLabel } from '../../src/admin-ui/nav.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { usageRows } from '../../src/admin-ui/storage.ts'
import { addressList, emailAddress, formatBytes, passwordProblem, quotaFrom } from '../../src/admin-ui/validate.ts'
import { ConnectedApps } from './connected.tsx'
import { useRecentSignIn } from './reauth.tsx'
import { formValues, type Loaded, useAction, useApp, useDebounced, useLoad, usePaged } from './hooks.ts'
import { AccountSharingCard } from './sharing.tsx'
import {
  Badge,
  Breadcrumb,
  Card,
  ConfirmButton,
  CopyButton,
  EmptyState,
  ErrorText,
  Loading,
  Page,
  Table,
} from './widgets.tsx'

const ACCOUNT_KINDS: readonly { kind: PrincipalKind; label: string }[] = [
  { kind: 'individual', label: 'Person' },
  { kind: 'shared', label: 'Shared mailbox' },
  { kind: 'resource', label: 'Resource (room, equipment)' },
]

export const SCOPES = ['imap', 'pop3', 'smtp', 'http', 'files'] as const

const ROLE_LABELS: Record<Role, string> = {
  operator: 'Operator (everything)',
  'tenant-admin': 'Tenant admin (this tenant)',
}
/** Operators may grant both roles; the server refuses `operator` from a tenant admin, who is offered only its own. */
const roleChoices = (operator: boolean): Role[] => (operator ? ['operator', 'tenant-admin'] : ['tenant-admin'])
const checkedRoles = (form: HTMLFormElement): Role[] =>
  [...form.querySelectorAll<HTMLInputElement>('input[name=role]:checked')].map((i) => i.value as Role)

export function Accounts(): JSX.Element {
  const { session, access, navigate, notify } = useApp()
  const [kind, setKind] = useState<PrincipalKind>('individual')
  const [search, setSearch] = useState('')
  const query = useDebounced(search, 250)
  const list = usePaged(
    (after) => session.directory.principals({ kind, search: query, limit: 200, after }),
    [kind, query],
  )
  const tenants = useLoad(() => (access.operator ? session.directory.tenants() : Promise.resolve([])), [])
  const create = useAction()
  const [newKind, setNewKind] = useState<PrincipalKind>('individual')
  const [formError, setFormError] = useState<string | null>(null)
  const submit = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const name = emailAddress(f.name ?? '')
    if (name === null) return setFormError('The address is not a valid email address.')
    const problem = f.password ? passwordProblem(f.password, f.confirm ?? '') : null
    if (problem) return setFormError(problem)
    const quota = quotaFrom(f)
    if (typeof quota === 'string') return setFormError(quota)
    setFormError(null)
    const input: PrincipalInput = {
      kind: (f.kind ?? 'individual') as PrincipalKind,
      name,
      emails: [name],
      ...(f.displayName ? { displayName: f.displayName } : {}),
      ...(f.password ? { password: f.password } : {}),
      ...(access.operator ? { tenant: f.tenant || null } : {}),
      roles: checkedRoles(form),
      ...(quota.storage !== null || quota.messages !== null || quota.mailboxes !== null ? { quota } : {}),
    }
    void create.run(async () => {
      const p = await session.directory.createPrincipal(input)
      form.reset()
      setNewKind('individual')
      notify(`Created ${p.name}`)
      navigate(formatRoute({ view: 'accounts', id: p.id }))
    })
  }
  return (
    <Page title="Accounts">
      <search class="toolbar" aria-label="Find accounts">
        <label>
          Kind
          <select value={kind} onChange={(e) => setKind((e.currentTarget as HTMLSelectElement).value as PrincipalKind)}>
            {ACCOUNT_KINDS.map((k) => (
              <option key={k.kind} value={k.kind}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Search
          <input
            type="search"
            value={search}
            placeholder="name or address"
            onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)}
          />
        </label>
      </search>
      <ErrorText error={list.error} />
      {list.data === undefined ? <Loading what="accounts" /> : <PrincipalTable items={list.data} view="accounts" />}
      <MoreButton list={list} />
      <Card title="New account">
        <form class="form" onSubmit={submit}>
          <label>
            Kind
            <select
              name="kind"
              onChange={(e) => setNewKind((e.currentTarget as HTMLSelectElement).value as PrincipalKind)}
            >
              {ACCOUNT_KINDS.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Email address
            <input name="name" type="email" required autocomplete="off" />
          </label>
          <label>
            Display name
            <input name="displayName" autocomplete="off" />
          </label>
          {access.operator ? (
            <label>
              Tenant
              <select name="tenant">
                <option value="">None</option>
                {(tenants.data ?? []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.id})
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <RoleFields choices={roleChoices(access.operator)} />
          {newKind === 'shared' ? (
            <p class="muted">
              A shared mailbox has no password (nobody signs in as it). After creating it, choose who can use it.
            </p>
          ) : (
            <>
              <label>
                Password
                <input name="password" type="password" autocomplete="new-password" />
              </label>
              <label>
                Repeat password
                <input name="confirm" type="password" autocomplete="new-password" />
              </label>
            </>
          )}
          <QuotaFields />
          <ErrorText error={formError ?? create.error} />
          <button class="primary" type="submit" disabled={create.busy}>
            Create account
          </button>
        </form>
      </Card>
    </Page>
  )
}

export function PrincipalTable({
  items,
  view,
  held,
}: {
  items: readonly Principal[]
  view: 'accounts' | 'groups'
  /** Posts held for moderation by list id: a count on each list's row, opening the list that holds them. */
  held?: ReadonlyMap<string, number>
}): JSX.Element {
  if (items.length === 0) return <EmptyState icon={view === 'accounts' ? 'accounts' : 'groups'} title="None found." />
  return (
    <Table label={view === 'accounts' ? 'Accounts' : 'Groups and lists'}>
      <thead>
        <tr>
          <th scope="col">Name</th>
          <th scope="col">Display name</th>
          <th scope="col">Tenant</th>
          <th scope="col">{view === 'accounts' ? 'Status' : 'Members'}</th>
        </tr>
      </thead>
      <tbody>
        {items.map((p) => (
          <tr key={p.id}>
            <th scope="row" class="mono">
              <a href={formatRoute({ view, id: p.id })}>{p.name}</a>
              <HeldCount id={p.id} count={held?.get(p.id) ?? 0} />
            </th>
            <td>{p.displayName ?? <span class="muted">—</span>}</td>
            <td class="mono">{p.tenant ?? '—'}</td>
            <td>
              {view === 'groups' ? (
                <span class="tnum">
                  <Badge kind="muted">{p.kind}</Badge> {p.members?.length ?? 0} members
                </span>
              ) : (
                <span class="badge-group">
                  {p.disabled ? <Badge kind="error">disabled</Badge> : <Badge kind="ok">active</Badge>}
                  {(p.roles ?? []).map((r) => (
                    <Badge key={r} kind="muted">
                      {r}
                    </Badge>
                  ))}
                </span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  )
}

/** The next page of a paged list, appended. */
export function MoreButton({ list }: { list: { next: string | null; more(): Promise<void> } }): JSX.Element | null {
  const action = useAction()
  if (list.next === null) return null
  return (
    <p class="buttons">
      <button type="button" class="ghost" disabled={action.busy} onClick={() => void action.run(list.more)}>
        More
      </button>
      <ErrorText error={action.error} />
    </p>
  )
}

/**
 * A list's held posts as a red count beside its name, opening its moderation queue; none held shows nothing. Beside
 * the name, it stays on screen on a phone, where the table scrolls sideways.
 */
function HeldCount({ id, count }: { id: string; count: number }): JSX.Element | null {
  if (count === 0) return null
  const label = heldPostsLabel(count)
  return (
    <a class="held-count" href={formatRoute({ view: 'groups', id, sub: 'held' })} aria-label={label} title={label}>
      {count}
    </a>
  )
}

function RoleFields({ choices, roles }: { choices: readonly Role[]; roles?: readonly Role[] }): JSX.Element {
  return (
    <fieldset>
      <legend>Roles</legend>
      {choices.map((r) => (
        <label key={r} class="check">
          <input type="checkbox" name="role" value={r} defaultChecked={roles?.includes(r) ?? false} />
          {ROLE_LABELS[r]}
        </label>
      ))}
    </fieldset>
  )
}

function QuotaFields({ quota }: { quota?: Quota | undefined }): JSX.Element {
  return (
    <fieldset>
      <legend>Quota (empty = unlimited)</legend>
      <label>
        Storage (mail, calendars, contacts and files)
        <input
          name="storage"
          placeholder="e.g. 2 GB"
          defaultValue={quota?.storage === null || quota?.storage === undefined ? '' : formatBytes(quota.storage)}
        />
      </label>
      <label>
        Messages
        <input name="messages" inputMode="numeric" defaultValue={String(quota?.messages ?? '')} />
      </label>
      <label>
        Mailboxes
        <input name="mailboxes" inputMode="numeric" defaultValue={String(quota?.mailboxes ?? '')} />
      </label>
    </fieldset>
  )
}

export function AccountDetail({ id }: { id: string }): JSX.Element {
  const { session, access, navigate, notify } = useApp()
  const p = useLoad(() => session.directory.principal(id), [id])
  const tenants = useLoad(() => (access.operator ? session.directory.tenants() : Promise.resolve([])), [])
  const save = useAction()
  const del = useAction()
  const signOut = useAction()
  const [formError, setFormError] = useState<string | null>(null)
  if (p.data === undefined)
    return <Page title="Account">{p.error ? <ErrorText error={p.error} /> : <Loading what="account" />}</Page>
  const principal = p.data
  const update = (input: PrincipalInput, message: string) =>
    save.run(async () => {
      await session.directory.updatePrincipal(principal.id, input)
      notify(message)
      p.reload()
    })
  const submit = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const emails = addressList(f.emails ?? '')
    if (emails.bad.length) return setFormError(`Not valid addresses: ${emails.bad.join(', ')}`)
    const quota = quotaFrom(f)
    if (typeof quota === 'string') return setFormError(quota)
    const roles = checkedRoles(form)
    setFormError(null)
    void update(
      {
        displayName: f.displayName || null,
        emails: emails.ok,
        quota,
        roles,
        ...(access.operator ? { tenant: f.tenant || null } : {}),
      },
      `Saved ${principal.name}`,
    )
  }
  return (
    <Page
      title={principal.displayName ? `${principal.displayName} <${principal.name}>` : principal.name}
      actions={
        <button
          type="button"
          class={principal.disabled ? 'primary' : 'danger'}
          disabled={save.busy}
          onClick={() =>
            update(
              { disabled: !principal.disabled },
              `${principal.disabled ? 'Enabled' : 'Disabled'} ${principal.name}`,
            )
          }
        >
          {principal.disabled ? 'Enable account' : 'Disable account'}
        </button>
      }
    >
      <div class="subbar">
        <Breadcrumb
          parent="Accounts"
          href={formatRoute({ view: 'accounts' })}
          label="← All accounts"
          current={principal.name}
          mono
        />
        <span class="meta-inline">
          {principal.disabled ? <Badge kind="error">disabled</Badge> : <Badge kind="ok">active</Badge>}
          <Badge kind="muted">{principal.kind}</Badge>
        </span>
      </div>
      <Card title="Profile">
        <form class="form" key={JSON.stringify(principal)} onSubmit={submit}>
          <label>
            Display name
            <input name="displayName" defaultValue={principal.displayName ?? ''} />
          </label>
          <label>
            Addresses (one per line)
            <textarea name="emails" rows={3} defaultValue={principal.emails.join('\n')} />
          </label>
          {access.operator ? (
            <label>
              Tenant
              <select name="tenant">
                <option value="">None</option>
                {(tenants.data ?? []).map((t) => (
                  // `selected` on the option: Preact sets a select's defaultValue before its options exist
                  <option key={t.id} value={t.id} selected={t.id === principal.tenant}>
                    {t.name} ({t.id})
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <QuotaFields quota={principal.quota} />
          <RoleFields choices={roleChoices(access.operator)} roles={principal.roles} />
          <ErrorText error={formError ?? save.error} />
          <button class="primary" type="submit" disabled={save.busy}>
            Save
          </button>
        </form>
      </Card>
      {principal.account !== null ? <UsageCard principal={principal} /> : null}
      {principal.account !== null ? <AccountSharingCard owner={principal} /> : null}
      {principal.account !== null ? <MaskedCard principal={principal} /> : null}
      {principal.kind === 'shared' ? null : <AccountCredentials principal={principal} />}
      {access.operator ? (
        <ConnectedApps
          list={() => session.directory.grants(principal.id)}
          revoke={(g) => session.directory.revokeGrant(principal.id, g)}
        />
      ) : null}
      <Card title="Sign out everywhere">
        <p class="muted">Ends its sessions, connected apps and app passwords. The password stays.</p>
        <ErrorText error={signOut.error} />
        <ConfirmButton
          label="Sign out everywhere"
          confirm={`Sign ${principal.name} out of every session, app and app password?`}
          onConfirm={() =>
            signOut.run(async () => {
              await session.directory.signOutEverywhere(principal.id)
              notify(`${principal.name} was signed out everywhere`)
            })
          }
        />
      </Card>
      <Card title="Delete">
        <p class="muted">
          Deletes its mail, calendars, contacts, files, Sieve scripts, shares and credentials for good. Disable the
          account to keep them. A legal hold blocks deletion.
        </p>
        <ErrorText error={del.error} />
        <ConfirmButton
          label="Delete account"
          confirm={`Delete ${principal.name} with all its mail, calendars, contacts and files? This cannot be undone.`}
          onConfirm={() =>
            del.run(async () => {
              await session.directory.deletePrincipal(principal.id)
              notify(`Deleted ${principal.name}`)
              navigate(formatRoute({ view: 'accounts' }))
            })
          }
        />
      </Card>
    </Page>
  )
}

/** What the account holds against its storage quota: one pool for mail, calendars, contacts and files. */
function UsageCard({ principal }: { principal: Principal }): JSX.Element {
  const { session } = useApp()
  const usage = useLoad(() => session.storage.usage(principal.id), [principal.id])
  return (
    <Card title="Storage">
      <ErrorText error={usage.error} />
      {usage.data ? (
        <dl class="stats" aria-label="Storage">
          {usageRows(usage.data).flatMap((r) => [
            <dt key={`${r.label}-t`}>{r.label}</dt>,
            <dd key={`${r.label}-d`}>{r.value}</dd>,
          ])}
        </dl>
      ) : usage.loading ? (
        <Loading what="storage use" />
      ) : null}
    </Card>
  )
}

function AccountCredentials({ principal }: { principal: Principal }): JSX.Element {
  const { session } = useApp()
  // the server asks for a recent sign-in when the account is the admin's own
  const { guard, prompt } = useRecentSignIn()
  const creds = useLoad(() => session.directory.credentials(principal.id), [principal.id])
  return (
    <>
      {prompt}
      <SetPassword principal={principal} creds={creds} guard={guard} />
      <AppPasswords
        creds={creds}
        create={(label, scopes) => guard(() => session.directory.createAppPassword(principal.id, { label, scopes }))}
        revoke={(c) => guard(() => session.directory.revokeCredential(principal.id, c))}
      />
    </>
  )
}

const MASKED_STATES: Readonly<Record<MaskedState, string>> = {
  pending: 'pending',
  enabled: 'enabled',
  disabled: 'disabled',
  deleted: 'deleted',
}

/** The account's masked addresses, read only but for switching one off or on; the user makes and deletes them. */
function MaskedCard({ principal }: { principal: Principal }): JSX.Element {
  const { session, notify } = useApp()
  const list = useLoad(() => session.directory.masked(principal.id), [principal.id])
  const action = useAction()
  const set = (m: MaskedEmail, state: 'enabled' | 'disabled') =>
    action.run(async () => {
      await session.directory.setMaskedState(principal.id, m.id, state)
      notify(`${state === 'disabled' ? 'Disabled' : 'Enabled'} ${m.email}`)
      list.reload()
    })
  return (
    <Card title="Masked addresses">
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading what="masked addresses" />
      ) : list.data.length === 0 ? (
        <EmptyState icon="mail" inline title="No masked addresses." />
      ) : (
        <Table label="Masked addresses">
          <thead>
            <tr>
              <th scope="col">Address</th>
              <th scope="col">Label</th>
              <th scope="col">State</th>
              <th scope="col">Created</th>
              <th scope="col">Last message</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((m) => (
              <tr key={m.id} data-masked={m.email}>
                <th scope="row" class="mono">
                  {m.email}
                </th>
                <td>{m.description || m.forDomain || '-'}</td>
                <td>
                  <Badge kind={m.state === 'enabled' ? 'ok' : m.state === 'pending' ? 'muted' : 'error'}>
                    {MASKED_STATES[m.state]}
                  </Badge>
                </td>
                <td class="tnum">{formatTime(m.createdAt)}</td>
                <td class="tnum">{m.lastMessageAt === null ? 'never' : formatTime(m.lastMessageAt)}</td>
                <td>
                  {m.state === 'enabled' || m.state === 'pending' ? (
                    <button type="button" class="small" disabled={action.busy} onClick={() => set(m, 'disabled')}>
                      Disable
                    </button>
                  ) : m.state === 'disabled' ? (
                    <button type="button" class="small" disabled={action.busy} onClick={() => set(m, 'enabled')}>
                      Enable
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  )
}

function SetPassword({
  principal,
  creds,
  guard,
}: {
  principal: Principal
  creds: Loaded<readonly Credential[]>
  guard: ReturnType<typeof useRecentSignIn>['guard']
}): JSX.Element {
  const { session, notify } = useApp()
  const action = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  const submit = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const p = passwordProblem(f.password ?? '', f.confirm ?? '')
    setProblem(p)
    if (p) return
    const revokeAppPasswords = f.revokeAppPasswords === 'on'
    void action.run(async () => {
      await guard(() => session.directory.setPassword(principal.id, f.password ?? '', { revokeAppPasswords }))
      form.reset()
      notify(
        `Password set for ${principal.name}; its sessions${revokeAppPasswords ? ' and app passwords' : ''} were signed out`,
      )
      if (revokeAppPasswords) creds.reload()
    })
  }
  return (
    <Card title="Set password">
      <form class="form" onSubmit={submit}>
        <label>
          New password
          <input name="password" type="password" autocomplete="new-password" required />
        </label>
        <label>
          Repeat new password
          <input name="confirm" type="password" autocomplete="new-password" required />
        </label>
        <RevokeAppPasswords creds={creds} />
        <ErrorText error={problem ?? action.error} />
        <button type="submit" disabled={action.busy}>
          Set password
        </button>
      </form>
    </Card>
  )
}

/** The password forms' choice to also revoke every app password; unchecked, mail apps stay signed in. */
export function RevokeAppPasswords({ creds }: { creds: Loaded<readonly Credential[]> }): JSX.Element {
  const count = creds.data?.filter((c) => c.kind === 'app-password').length
  return (
    <label class="check">
      <input type="checkbox" name="revokeAppPasswords" /> Also revoke app passwords (sign out mail apps)
      {count === undefined ? null : (
        <span class="muted">{count === 1 ? '1 app password' : `${count} app passwords`}</span>
      )}
    </label>
  )
}

/**
 * App passwords for mail clients that cannot do the web sign-in; the secret is shown once. `creds` is shared with the
 * password form, which shows the count and reloads it after revoking them.
 */
export function AppPasswords({
  creds,
  create,
  revoke,
}: {
  creds: Loaded<readonly Credential[]>
  create: (label: string, scopes: string[]) => Promise<CreatedAppPassword>
  revoke: (id: string) => Promise<void>
}): JSX.Element {
  const { notify } = useApp()
  const action = useAction()
  const [created, setCreated] = useState<CreatedAppPassword | null>(null)
  const submit = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const scopes = [...form.querySelectorAll<HTMLInputElement>('input[name=scope]:checked')].map((i) => i.value)
    void action.run(async () => {
      setCreated(await create(f.label?.trim() || 'app password', scopes))
      form.reset()
      creds.reload()
    })
  }
  const apps = (creds.data ?? []).filter((c) => c.kind === 'app-password')
  return (
    <Card title="App passwords">
      <ErrorText error={creds.error ?? action.error} />
      {created ? (
        <div class="secret" role="status">
          <p>
            New app password <strong>{created.label}</strong>. Copy it now: it is not shown again.
          </p>
          <div class="secret-row">
            <code class="mono" data-secret>
              {created.secret}
            </code>
            <CopyButton text={created.secret} label="app password" />
            <button type="button" class="small" onClick={() => setCreated(null)}>
              Done
            </button>
          </div>
        </div>
      ) : null}
      {apps.length === 0 ? (
        <EmptyState icon="key" inline title="No app passwords." />
      ) : (
        <Table label="App passwords">
          <thead>
            <tr>
              <th scope="col">Label</th>
              <th scope="col">Protocols</th>
              <th scope="col">Created</th>
              <th scope="col">Last used</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {apps.map((c) => (
              <tr key={c.id} data-credential={c.id}>
                <th scope="row">{c.label ?? c.id}</th>
                <td class="mono">{c.scopes?.length ? c.scopes.join(', ') : 'all'}</td>
                <td class="tnum">{formatTime(c.createdAt)}</td>
                <td class="tnum">{c.lastUsedAt ? formatTime(c.lastUsedAt) : 'never'}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label="Revoke"
                      confirm={`Revoke ${c.label ?? 'this app password'}?`}
                      onConfirm={() =>
                        action.run(async () => {
                          await revoke(c.id)
                          notify(`Revoked ${c.label ?? c.id}`)
                          creds.reload()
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
      <form class="form" onSubmit={submit}>
        <label>
          Label
          <input name="label" placeholder="e.g. Phone" required />
        </label>
        <fieldset>
          <legend>Protocols (none = all)</legend>
          {SCOPES.map((s) => (
            <label key={s} class="check">
              <input type="checkbox" name="scope" value={s} /> {s.toUpperCase()}
            </label>
          ))}
        </fieldset>
        <button type="submit" disabled={action.busy}>
          Create app password
        </button>
      </form>
    </Card>
  )
}
