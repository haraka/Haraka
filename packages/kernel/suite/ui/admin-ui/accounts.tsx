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
import { adminAccounts } from './accounts.i18n.ts'
import { ConnectedApps } from './connected.tsx'
import { useRecentSignIn } from './reauth.tsx'
import { formValues, type Loaded, useAction, useApp, useDebounced, useLoad, usePaged } from './hooks.ts'
import { Trans, useT } from './i18n.tsx'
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

const ACCOUNT_KINDS = [
  { kind: 'individual', label: 'kind.individual' },
  { kind: 'shared', label: 'kind.shared' },
  { kind: 'resource', label: 'kind.resource' },
] as const satisfies readonly { kind: PrincipalKind; label: string }[]

/** What a kind badge says for each kind the directory knows. */
export const KIND_BADGES = {
  individual: 'badge.individual',
  group: 'badge.group',
  list: 'badge.list',
  shared: 'badge.shared',
  resource: 'badge.resource',
  domain: 'badge.domain',
  tenant: 'badge.tenant',
} as const satisfies Record<PrincipalKind, string>

export const ROLE_BADGES = {
  operator: 'badge.operator',
  'tenant-admin': 'badge.tenant-admin',
} as const satisfies Record<Role, string>

export const SCOPES = ['imap', 'pop3', 'smtp', 'http', 'files'] as const

const ROLE_LABELS = { operator: 'role.operator', 'tenant-admin': 'role.tenant-admin' } as const satisfies Record<
  Role,
  string
>
/** Operators may grant both roles; the server refuses `operator` from a tenant admin, who is offered only its own. */
const roleChoices = (operator: boolean): Role[] => (operator ? ['operator', 'tenant-admin'] : ['tenant-admin'])
const checkedRoles = (form: HTMLFormElement): Role[] =>
  [...form.querySelectorAll<HTMLInputElement>('input[name=role]:checked')].map((i) => i.value as Role)

export function Accounts(): JSX.Element {
  const { session, access, navigate, notify } = useApp()
  const t = useT(adminAccounts)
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
    if (name === null) return setFormError(t('problem.address'))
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
      notify(t('created', { name: p.name }))
      navigate(formatRoute({ view: 'accounts', id: p.id }))
    })
  }
  return (
    <Page title={t('title')}>
      <search class="toolbar" aria-label={t('search.label')}>
        <label>
          {t('field.kind')}
          <select value={kind} onChange={(e) => setKind((e.currentTarget as HTMLSelectElement).value as PrincipalKind)}>
            {ACCOUNT_KINDS.map((k) => (
              <option key={k.kind} value={k.kind}>
                {t(k.label)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('field.search')}
          <input
            type="search"
            value={search}
            placeholder={t('search.placeholder')}
            onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)}
          />
        </label>
      </search>
      <ErrorText error={list.error} />
      {list.data === undefined ? (
        <Loading message={t('loading')} />
      ) : (
        <PrincipalTable items={list.data} view="accounts" />
      )}
      <MoreButton list={list} />
      <Card title={t('new.title')}>
        <form class="form" onSubmit={submit}>
          <label>
            {t('field.kind')}
            <select
              name="kind"
              onChange={(e) => setNewKind((e.currentTarget as HTMLSelectElement).value as PrincipalKind)}
            >
              {ACCOUNT_KINDS.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {t(k.label)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('field.email')}
            <input name="name" type="email" required autocomplete="off" />
          </label>
          <label>
            {t('field.displayName')}
            <input name="displayName" autocomplete="off" />
          </label>
          {access.operator ? (
            <label>
              {t('field.tenant')}
              <select name="tenant">
                <option value="">{t('tenant.none')}</option>
                {(tenants.data ?? []).map((tenant) => (
                  <option key={tenant.id} value={tenant.id}>
                    {tenant.name} ({tenant.id})
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <RoleFields choices={roleChoices(access.operator)} />
          {newKind === 'shared' ? (
            <p class="muted">{t('shared.note')}</p>
          ) : (
            <>
              <label>
                {t('field.password')}
                <input name="password" type="password" autocomplete="new-password" />
              </label>
              <label>
                {t('field.repeatPassword')}
                <input name="confirm" type="password" autocomplete="new-password" />
              </label>
            </>
          )}
          <QuotaFields />
          <ErrorText error={formError ?? create.error} />
          <button class="primary" type="submit" disabled={create.busy}>
            {t('new.submit')}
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
  const t = useT(adminAccounts)
  if (items.length === 0)
    return <EmptyState icon={view === 'accounts' ? 'accounts' : 'groups'} title={t('table.empty')} />
  return (
    <Table label={t(view === 'accounts' ? 'table.accounts' : 'table.groups')}>
      <thead>
        <tr>
          <th scope="col">{t('col.name')}</th>
          <th scope="col">{t('col.displayName')}</th>
          <th scope="col">{t('col.tenant')}</th>
          <th scope="col">{t(view === 'accounts' ? 'col.status' : 'col.members')}</th>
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
                  <Badge kind="muted">{t(KIND_BADGES[p.kind])}</Badge> {t('members', { count: p.members?.length ?? 0 })}
                </span>
              ) : (
                <span class="badge-group">
                  {p.disabled ? (
                    <Badge kind="error">{t('status.disabled')}</Badge>
                  ) : (
                    <Badge kind="ok">{t('status.active')}</Badge>
                  )}
                  {(p.roles ?? []).map((r) => (
                    <Badge key={r} kind="muted">
                      {t(ROLE_BADGES[r])}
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
  const t = useT(adminAccounts)
  const action = useAction()
  if (list.next === null) return null
  return (
    <p class="buttons">
      <button type="button" class="ghost" disabled={action.busy} onClick={() => void action.run(list.more)}>
        {t('more')}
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
  const t = useT(adminAccounts)
  return (
    <fieldset>
      <legend>{t('roles.legend')}</legend>
      {choices.map((r) => (
        <label key={r} class="check">
          <input type="checkbox" name="role" value={r} defaultChecked={roles?.includes(r) ?? false} />
          {t(ROLE_LABELS[r])}
        </label>
      ))}
    </fieldset>
  )
}

function QuotaFields({ quota }: { quota?: Quota | undefined }): JSX.Element {
  const t = useT(adminAccounts)
  return (
    <fieldset>
      <legend>{t('quota.legend')}</legend>
      <label>
        {t('quota.storage')}
        <input
          name="storage"
          placeholder={t('quota.storage.placeholder')}
          defaultValue={quota?.storage === null || quota?.storage === undefined ? '' : formatBytes(quota.storage)}
        />
      </label>
      <label>
        {t('quota.messages')}
        <input name="messages" inputMode="numeric" defaultValue={String(quota?.messages ?? '')} />
      </label>
      <label>
        {t('quota.mailboxes')}
        <input name="mailboxes" inputMode="numeric" defaultValue={String(quota?.mailboxes ?? '')} />
      </label>
    </fieldset>
  )
}

export function AccountDetail({ id }: { id: string }): JSX.Element {
  const { session, access, navigate, notify } = useApp()
  const t = useT(adminAccounts)
  const p = useLoad(() => session.directory.principal(id), [id])
  const tenants = useLoad(() => (access.operator ? session.directory.tenants() : Promise.resolve([])), [])
  const save = useAction()
  const del = useAction()
  const signOut = useAction()
  const [signOuts, setSignOuts] = useState(0)
  const [formError, setFormError] = useState<string | null>(null)
  if (p.data === undefined)
    return (
      <Page title={t('detail.title')}>
        {p.error ? <ErrorText error={p.error} /> : <Loading message={t('detail.loading')} />}
      </Page>
    )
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
    if (emails.bad.length) return setFormError(t('problem.addresses', { addresses: emails.bad.join(', ') }))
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
      t('detail.saved', { name: principal.name }),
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
              t(principal.disabled ? 'detail.enabled' : 'detail.disabled', { name: principal.name }),
            )
          }
        >
          {t(principal.disabled ? 'detail.enable' : 'detail.disable')}
        </button>
      }
    >
      <div class="subbar">
        <Breadcrumb
          parent={t('title')}
          href={formatRoute({ view: 'accounts' })}
          label={t('detail.back')}
          current={principal.name}
          mono
        />
        <span class="meta-inline">
          {principal.disabled ? (
            <Badge kind="error">{t('status.disabled')}</Badge>
          ) : (
            <Badge kind="ok">{t('status.active')}</Badge>
          )}
          <Badge kind="muted">{t(KIND_BADGES[principal.kind])}</Badge>
        </span>
      </div>
      <Card title={t('profile.title')}>
        <form class="form" key={JSON.stringify(principal)} onSubmit={submit}>
          <label>
            {t('field.displayName')}
            <input name="displayName" defaultValue={principal.displayName ?? ''} />
          </label>
          <label>
            {t('profile.addresses')}
            <textarea name="emails" rows={3} defaultValue={principal.emails.join('\n')} />
          </label>
          {access.operator ? (
            <label>
              {t('field.tenant')}
              <select name="tenant">
                <option value="">{t('tenant.none')}</option>
                {(tenants.data ?? []).map((tenant) => (
                  // `selected` on the option: Preact sets a select's defaultValue before its options exist
                  <option key={tenant.id} value={tenant.id} selected={tenant.id === principal.tenant}>
                    {tenant.name} ({tenant.id})
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <QuotaFields quota={principal.quota} />
          <RoleFields choices={roleChoices(access.operator)} roles={principal.roles} />
          <ErrorText error={formError ?? save.error} />
          <button class="primary" type="submit" disabled={save.busy}>
            {t('profile.save')}
          </button>
        </form>
      </Card>
      {principal.account !== null ? <UsageCard principal={principal} /> : null}
      {principal.account !== null ? <AccountSharingCard owner={principal} /> : null}
      {principal.account !== null ? <MaskedCard principal={principal} /> : null}
      {principal.kind === 'shared' ? null : <AccountCredentials principal={principal} reloadKey={signOuts} />}
      {access.operator ? (
        <ConnectedApps
          list={() => session.directory.grants(principal.id)}
          revoke={(g) => session.directory.revokeGrant(principal.id, g)}
        />
      ) : null}
      <Card title={t('signout.title')}>
        <p class="muted">{t('signout.note')}</p>
        <ErrorText error={signOut.error} />
        <ConfirmButton
          label={t('signout.title')}
          confirm={t('signout.confirm', { name: principal.name })}
          onConfirm={() =>
            signOut.run(async () => {
              await session.directory.signOutEverywhere(principal.id)
              setSignOuts((n) => n + 1)
              notify(t('signout.done', { name: principal.name }))
            })
          }
        />
      </Card>
      <Card title={t('delete.title')}>
        <p class="muted">{t('delete.note')}</p>
        <ErrorText error={del.error} />
        <ConfirmButton
          label={t('delete.button')}
          confirm={t('delete.confirm', { name: principal.name })}
          onConfirm={() =>
            del.run(async () => {
              await session.directory.deletePrincipal(principal.id)
              notify(t('delete.done', { name: principal.name }))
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
  const t = useT(adminAccounts)
  const usage = useLoad(() => session.storage.usage(principal.id), [principal.id])
  return (
    <Card title={t('storage.title')}>
      <ErrorText error={usage.error} />
      {usage.data ? (
        <dl class="stats" aria-label={t('storage.title')}>
          {usageRows(usage.data).flatMap((r) => [
            <dt key={`${r.label}-t`}>{r.label}</dt>,
            <dd key={`${r.label}-d`}>{r.value}</dd>,
          ])}
        </dl>
      ) : usage.loading ? (
        <Loading message={t('storage.loading')} />
      ) : null}
    </Card>
  )
}

/** `reloadKey` changes when the page revokes credentials outside this card (Sign out everywhere). */
function AccountCredentials({ principal, reloadKey }: { principal: Principal; reloadKey: number }): JSX.Element {
  const { session } = useApp()
  // the server asks for a recent sign-in when the account is the admin's own
  const { guard, prompt } = useRecentSignIn()
  const creds = useLoad(() => session.directory.credentials(principal.id), [principal.id, reloadKey])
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

const MASKED_STATES = {
  pending: 'masked.state.pending',
  enabled: 'masked.state.enabled',
  disabled: 'masked.state.disabled',
  deleted: 'masked.state.deleted',
} as const satisfies Record<MaskedState, string>

/** The account's masked addresses, read only but for switching one off or on; the user makes and deletes them. */
function MaskedCard({ principal }: { principal: Principal }): JSX.Element {
  const { session, notify } = useApp()
  const t = useT(adminAccounts)
  const list = useLoad(() => session.directory.masked(principal.id), [principal.id])
  const action = useAction()
  const set = (m: MaskedEmail, state: 'enabled' | 'disabled') =>
    action.run(async () => {
      await session.directory.setMaskedState(principal.id, m.id, state)
      notify(t(state === 'disabled' ? 'masked.disabled' : 'masked.enabled', { address: m.email }))
      list.reload()
    })
  return (
    <Card title={t('masked.title')}>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading message={t('masked.loading')} />
      ) : list.data.length === 0 ? (
        <EmptyState icon="mail" inline title={t('masked.empty')} />
      ) : (
        <Table label={t('masked.title')}>
          <thead>
            <tr>
              <th scope="col">{t('masked.col.address')}</th>
              <th scope="col">{t('masked.col.label')}</th>
              <th scope="col">{t('masked.col.state')}</th>
              <th scope="col">{t('masked.col.created')}</th>
              <th scope="col">{t('masked.col.last')}</th>
              <th scope="col">{t('masked.col.actions')}</th>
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
                    {t(MASKED_STATES[m.state])}
                  </Badge>
                </td>
                <td class="tnum">{formatTime(m.createdAt)}</td>
                <td class="tnum">{m.lastMessageAt === null ? t('never') : formatTime(m.lastMessageAt)}</td>
                <td>
                  {m.state === 'enabled' || m.state === 'pending' ? (
                    <button type="button" class="small" disabled={action.busy} onClick={() => set(m, 'disabled')}>
                      {t('masked.disable')}
                    </button>
                  ) : m.state === 'disabled' ? (
                    <button type="button" class="small" disabled={action.busy} onClick={() => set(m, 'enabled')}>
                      {t('masked.enable')}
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
  const t = useT(adminAccounts)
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
      notify(t(revokeAppPasswords ? 'password.doneRevoked' : 'password.done', { name: principal.name }))
      if (revokeAppPasswords) creds.reload()
    })
  }
  return (
    <Card title={t('password.title')}>
      <form class="form" onSubmit={submit}>
        <label>
          {t('password.new')}
          <input name="password" type="password" autocomplete="new-password" required />
        </label>
        <label>
          {t('password.repeat')}
          <input name="confirm" type="password" autocomplete="new-password" required />
        </label>
        <RevokeAppPasswords creds={creds} />
        <ErrorText error={problem ?? action.error} />
        <button type="submit" disabled={action.busy}>
          {t('password.title')}
        </button>
      </form>
    </Card>
  )
}

/** The password forms' choice to also revoke every app password; unchecked, mail apps stay signed in. */
export function RevokeAppPasswords({ creds }: { creds: Loaded<readonly Credential[]> }): JSX.Element {
  const t = useT(adminAccounts)
  const count = creds.data?.filter((c) => c.kind === 'app-password').length
  return (
    <label class="check">
      <input type="checkbox" name="revokeAppPasswords" /> {t('revoke.also')}
      {count === undefined ? null : <span class="muted">{t('revoke.count', { count })}</span>}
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
  const t = useT(adminAccounts)
  const action = useAction()
  const [created, setCreated] = useState<CreatedAppPassword | null>(null)
  const submit = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const scopes = [...form.querySelectorAll<HTMLInputElement>('input[name=scope]:checked')].map((i) => i.value)
    void action.run(async () => {
      setCreated(await create(f.label?.trim() || t('apps.default'), scopes))
      form.reset()
      creds.reload()
    })
  }
  const apps = (creds.data ?? []).filter((c) => c.kind === 'app-password')
  return (
    <Card title={t('apps.title')}>
      <ErrorText error={creds.error ?? action.error} />
      {created ? (
        <div class="secret" role="status">
          <p>
            <Trans ns={adminAccounts} k="apps.created" slots={{ name: <strong>{created.label}</strong> }} />
          </p>
          <div class="secret-row">
            <code class="mono" data-secret>
              {created.secret}
            </code>
            <CopyButton text={created.secret} label={t('apps.copyName')} />
            <button type="button" class="small" onClick={() => setCreated(null)}>
              {t('apps.done')}
            </button>
          </div>
        </div>
      ) : null}
      {apps.length === 0 ? (
        <EmptyState icon="key" inline title={t('apps.empty')} />
      ) : (
        <Table label={t('apps.title')}>
          <thead>
            <tr>
              <th scope="col">{t('apps.col.label')}</th>
              <th scope="col">{t('apps.col.protocols')}</th>
              <th scope="col">{t('apps.col.created')}</th>
              <th scope="col">{t('apps.col.lastUsed')}</th>
              <th scope="col">{t('apps.col.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {apps.map((c) => (
              <tr key={c.id} data-credential={c.id}>
                <th scope="row">{c.label ?? c.id}</th>
                <td class="mono">{c.scopes?.length ? c.scopes.join(', ') : t('apps.allProtocols')}</td>
                <td class="tnum">{formatTime(c.createdAt)}</td>
                <td class="tnum">{c.lastUsedAt ? formatTime(c.lastUsedAt) : t('never')}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label={t('apps.revoke')}
                      confirm={c.label ? t('apps.revoke.confirm', { name: c.label }) : t('apps.revoke.confirmThis')}
                      onConfirm={() =>
                        action.run(async () => {
                          await revoke(c.id)
                          notify(t('apps.revoked', { name: c.label ?? c.id }))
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
          {t('apps.form.label')}
          <input name="label" placeholder={t('apps.form.placeholder')} required />
        </label>
        <fieldset>
          <legend>{t('apps.form.protocols')}</legend>
          {SCOPES.map((s) => (
            <label key={s} class="check">
              <input type="checkbox" name="scope" value={s} /> {s.toUpperCase()}
            </label>
          ))}
        </fieldset>
        <button type="submit" disabled={action.busy}>
          {t('apps.form.submit')}
        </button>
      </form>
    </Card>
  )
}
