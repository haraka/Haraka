import type { JSX } from 'preact'
import { useEffect, useMemo, useState } from 'preact/hooks'
import { ApiError } from '../../src/admin-ui/api.ts'
import { domainSeverity } from '../../src/admin-ui/dns-status.ts'
import type { Domain } from '../../src/admin-ui/directory.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import { canManageDomains } from '../../src/admin-ui/nav.ts'
import { type DkimAlgorithm, type DkimKey, type DoctorReport, sortKeys } from '../../src/admin-ui/onboard.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { OnboardingWizard, STEPS, type Step } from '../../src/admin-ui/wizard.ts'
import { BlocklistsCard } from './blocklists.tsx'
import { DoctorTable, RecordsTable } from './dns.tsx'
import { formValues, useAction, useApp, useLoad, useStore } from './hooks.ts'
import { PublishCard } from './publish.tsx'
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

function DnsBadge({ domain }: { domain: string }): JSX.Element {
  const { dns } = useApp()
  const status = dns?.find((d) => d.domain === domain)
  if (!status) return <span class="muted">not checked yet</span>
  const severity = domainSeverity(status)
  const failing = status.checks.filter((c) => c.required && ['missing', 'wrong', 'error'].includes(c.status)).length
  return (
    <a href={formatRoute({ view: 'domains', id: domain, sub: 'dns' })}>
      <Badge kind={severity ?? 'ok'}>
        {severity === 'error' ? `${failing} to fix` : severity === 'warn' ? 'advice' : 'OK'}
      </Badge>
    </a>
  )
}

export function Domains(): JSX.Element {
  const { session, access, notify, reloadStatus } = useApp()
  const list = useLoad(() => session.directory.domains(), [])
  const action = useAction()
  const manage = canManageDomains(access)
  return (
    <Page
      title="Domains"
      actions={
        manage ? (
          <a class="button primary" href={formatRoute({ view: 'domains', id: 'new' })}>
            Add domain
          </a>
        ) : null
      }
    >
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading what="domains" />
      ) : list.data.length === 0 ? (
        <EmptyState
          icon="domains"
          title="No domains yet."
          detail="Add a domain to generate DKIM keys and DNS records."
        />
      ) : (
        <Table label="Domains">
          <thead>
            <tr>
              <th scope="col">Domain</th>
              <th scope="col">Kind</th>
              <th scope="col">Tenant</th>
              <th scope="col">DNS</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((d) => (
              <tr key={d.name}>
                <th scope="row" class="mono">
                  <a href={formatRoute({ view: 'domains', id: d.name })}>{d.name}</a>
                </th>
                <td>{d.kind === 'alias' ? `alias of ${d.aliasOf}` : d.kind}</td>
                <td>{d.tenant ?? '—'}</td>
                <td>{d.kind === 'local' ? <DnsBadge domain={d.name} /> : '—'}</td>
                <td>
                  <div class="actions">
                    {manage ? (
                      <>
                        <a class="button small" href={formatRoute({ view: 'domains', id: d.name, sub: 'setup' })}>
                          Setup
                        </a>
                        <ConfirmButton
                          label="Delete"
                          confirm={`Delete ${d.name}?`}
                          onConfirm={() =>
                            action.run(async () => {
                              await session.directory.deleteDomain(d.name)
                              notify(`Deleted ${d.name}`)
                              list.reload()
                              reloadStatus()
                            })
                          }
                        />
                      </>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {access.operator ? <BlocklistsCard /> : null}
    </Page>
  )
}

/**
 * A domain's page. `section` `dns` or `publish` scrolls to that card; `focus` names the check to highlight (the
 * warnings link here).
 */
export function DomainDetail({
  name,
  section = null,
  focus = null,
}: {
  name: string
  section?: string | null
  focus?: string | null
}): JSX.Element {
  const { session, access, reloadStatus } = useApp()
  const domain = useLoad(() => session.directory.domain(name), [name])
  const records = useLoad(() => session.onboard.records(name), [name])
  const latest = useLoad(() => session.onboard.latestReport(name), [name])
  const [checked, setReport] = useState<DoctorReport | null>(null)
  const report = checked ?? latest.data ?? null
  const check = useAction()
  const manage = canManageDomains(access)
  const showReport = (r: DoctorReport) => {
    setReport(r)
    reloadStatus()
  }
  useEffect(() => {
    const target = section === 'publish' ? 'card-publish-dns-records' : section === 'dns' ? 'card-dns-check' : null
    if (target && !focus) document.getElementById(target)?.scrollIntoView({ block: 'start' })
  }, [section, focus, report === null])
  return (
    <Page
      title={name}
      actions={
        manage ? (
          <a class="button" href={formatRoute({ view: 'domains', id: name, sub: 'setup' })}>
            Setup wizard
          </a>
        ) : null
      }
    >
      <div class="subbar">
        <Breadcrumb
          parent="Domains"
          href={formatRoute({ view: 'domains' })}
          label="← All domains"
          current={name}
          mono
        />
        {domain.data ? (
          <span class="meta-inline">
            <Badge kind="muted">{domain.data.kind}</Badge>
            <span>
              Tenant: <strong>{domain.data.tenant ?? 'none'}</strong>
            </span>
            {domain.data.catchAll ? (
              <span>
                Catch-all: <strong class="mono">{domain.data.catchAll}</strong>
              </span>
            ) : null}
          </span>
        ) : null}
      </div>
      <ErrorText error={domain.error} />
      <Card title="DNS check">
        <p>
          <button
            type="button"
            disabled={check.busy}
            onClick={() => check.run(async () => showReport(await session.onboard.doctor(name)))}
          >
            {check.busy ? 'Checking…' : report ? 'Re-check DNS' : 'Check DNS'}
          </button>
        </p>
        <ErrorText error={check.error ?? latest.error} />
        {report ? <DoctorTable report={report} highlight={focus} /> : null}
      </Card>
      {domain.data?.kind === 'local' ? (
        <SubaddressCard domain={domain.data} manage={manage} onSaved={domain.reload} />
      ) : null}
      {domain.data?.kind === 'local' ? (
        <MaskedEmailCard domain={domain.data} manage={manage} onSaved={domain.reload} />
      ) : null}
      {domain.data?.kind === 'local' ? (
        <BookingPagesCard domain={domain.data} manage={manage} onSaved={domain.reload} />
      ) : null}
      {domain.data?.kind === 'local' ? (
        <SwitchCard
          domain={domain.data}
          manage={manage}
          onSaved={domain.reload}
          field="videoCalls"
          title="Video calls"
          label="Video calls on new meetings"
        />
      ) : null}
      {domain.data?.kind === 'local' ? (
        <SwitchCard
          domain={domain.data}
          manage={manage}
          onSaved={domain.reload}
          field="files"
          title="Files"
          label="File storage for accounts of this domain"
        />
      ) : null}
      <DkimCard domain={name} manage={manage} onChange={records.reload} />
      <PublishCard domain={name} onPublished={showReport} />
      <Card title="DNS records">
        <ErrorText error={records.error} />
        {records.data ? <RecordsTable records={records.data} /> : <Loading what="records" />}
      </Card>
    </Page>
  )
}

/** A local domain's subaddress separators: its own, or the server's (auth.ini `[main] separators`) when unset. */
function SubaddressCard({
  domain,
  manage,
  onSaved,
}: {
  domain: Domain
  manage: boolean
  onSaved: () => void
}): JSX.Element {
  const { session, notify } = useApp()
  const action = useAction()
  const [serverDefault, setServerDefault] = useState(domain.separators === undefined)
  const save = (e: Event) => {
    const typed = formValues(e).separators ?? ''
    const separators = serverDefault ? undefined : typed
    void action.run(async () => {
      await session.directory.putDomain({ ...domain, separators })
      notify(`Saved the subaddress separators of ${domain.name}`)
      onSaved()
    })
  }
  return (
    <Card title="Subaddresses">
      <ErrorText error={action.error} />
      <form class="form" onSubmit={save}>
        <label>
          Subaddress separators
          <input
            name="separators"
            class="mono"
            maxLength={5}
            autocomplete="off"
            spellcheck={false}
            defaultValue={domain.separators ?? ''}
            disabled={!manage || serverDefault}
          />
        </label>
        <p class="muted">
          Characters that start a tag: with + and -, matt+news@ and matt-news@ reach matt@. Empty: none. Unset: the
          server default (auth.ini).
        </p>
        <label class="check">
          <input
            type="checkbox"
            checked={serverDefault}
            disabled={!manage}
            onChange={(e) => setServerDefault(e.currentTarget.checked)}
          />{' '}
          Unset (server default)
        </label>
        {manage ? (
          <button class="primary" type="submit" disabled={action.busy}>
            Save
          </button>
        ) : null}
      </form>
    </Card>
  )
}

const MASKED_CHOICES = [
  ['default', 'Only for accounts whose primary address is here'],
  ['allowed', 'For every account with an address here'],
  ['refused', 'Never'],
] as const

/** Whether the domain's accounts may make masked addresses here (`DomainInfo.maskedEmail`). */
function MaskedEmailCard({
  domain,
  manage,
  onSaved,
}: {
  domain: Domain
  manage: boolean
  onSaved: () => void
}): JSX.Element {
  const { session, notify } = useApp()
  const action = useAction()
  const [choice, setChoice] = useState<string>(
    domain.maskedEmail === undefined ? 'default' : domain.maskedEmail ? 'allowed' : 'refused',
  )
  const save = (e: Event) => {
    e.preventDefault()
    const { maskedEmail: _old, ...rest } = domain
    void action.run(async () => {
      await session.directory.putDomain(choice === 'default' ? rest : { ...rest, maskedEmail: choice === 'allowed' })
      notify(`Saved the masked address setting of ${domain.name}`)
      onSaved()
    })
  }
  return (
    <Card title="Masked addresses">
      <ErrorText error={action.error} />
      <form class="form" onSubmit={save}>
        <label>
          Masked addresses here
          <select
            name="maskedEmail"
            disabled={!manage}
            value={choice}
            onChange={(e) => setChoice(e.currentTarget.value)}
          >
            {MASKED_CHOICES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {manage ? (
          <button class="primary" type="submit" disabled={action.busy}>
            Save
          </button>
        ) : null}
      </form>
    </Card>
  )
}

/** Whether accounts whose primary address is here may publish booking pages (`DomainInfo.bookingPages`). */
function BookingPagesCard({
  domain,
  manage,
  onSaved,
}: {
  domain: Domain
  manage: boolean
  onSaved: () => void
}): JSX.Element {
  const { session, notify } = useApp()
  const action = useAction()
  const [allowed, setAllowed] = useState(domain.bookingPages !== false)
  const save = (e: Event) => {
    e.preventDefault()
    void action.run(async () => {
      await session.directory.putDomain({ ...domain, bookingPages: allowed ? undefined : false })
      notify(`Saved the booking page setting of ${domain.name}`)
      onSaved()
    })
  }
  return (
    <Card title="Booking pages">
      <ErrorText error={action.error} />
      <form class="form" onSubmit={save}>
        <label class="check">
          <input
            type="checkbox"
            name="bookingPages"
            checked={allowed}
            disabled={!manage}
            onChange={(e) => setAllowed(e.currentTarget.checked)}
          />{' '}
          Accounts here may publish booking pages
        </label>
        {manage ? (
          <button class="primary" type="submit" disabled={action.busy}>
            Save
          </button>
        ) : null}
      </form>
    </Card>
  )
}

type DomainSwitch = 'videoCalls' | 'files'

/** A checkbox for a domain setting that is on unless the directory says `false`; saving it on removes the setting. */
function SwitchCard({
  domain,
  manage,
  onSaved,
  field,
  title,
  label,
}: {
  domain: Domain
  manage: boolean
  onSaved: () => void
  field: DomainSwitch
  title: string
  label: string
}): JSX.Element {
  const { session, notify } = useApp()
  const action = useAction()
  const [allowed, setAllowed] = useState(domain[field] !== false)
  const save = (e: Event) => {
    e.preventDefault()
    void action.run(async () => {
      await session.directory.putDomain({ ...domain, [field]: allowed ? undefined : false })
      notify(`Saved the ${title.toLowerCase()} setting of ${domain.name}`)
      onSaved()
    })
  }
  return (
    <Card title={title}>
      <ErrorText error={action.error} />
      <form class="form" onSubmit={save}>
        <label class="check">
          <input
            type="checkbox"
            name={field}
            checked={allowed}
            disabled={!manage}
            onChange={(e) => setAllowed(e.currentTarget.checked)}
          />{' '}
          {label}
        </label>
        {manage ? (
          <button class="primary" type="submit" disabled={action.busy}>
            Save
          </button>
        ) : null}
      </form>
    </Card>
  )
}

/** A retired key whose record must stay published: mail signed with it may still be verified. */
const kept = (k: DkimKey) => k.keepUntil !== undefined && Date.parse(k.keepUntil) > Date.now()

/** DKIM keys and rotation: generate a pending key, publish it, activate it, delete the retired one once it may go. */
export function DkimCard({
  domain,
  manage,
  onChange,
}: {
  domain: string
  manage: boolean
  onChange?: () => void
}): JSX.Element {
  const { session, notify } = useApp()
  const keys = useLoad(async () => sortKeys(await session.onboard.dkim(domain)), [domain])
  const action = useAction()
  const [unpublished, setUnpublished] = useState<string | null>(null)
  const changed = () => {
    keys.reload()
    onChange?.()
  }
  const activate = (selector: string, force: boolean) =>
    action.run(async () => {
      try {
        await session.onboard.activateDkim(domain, selector, force)
        setUnpublished(null)
        notify(`Activated DKIM key ${selector}`)
        changed()
      } catch (err) {
        if (err instanceof ApiError && err.type === 'dkim-not-published') setUnpublished(selector)
        throw err
      }
    })
  const generate = (e: Event) => {
    const algorithm = (formValues(e).algorithm ?? 'rsa-sha256') as DkimAlgorithm
    void action.run(async () => {
      const key = await session.onboard.generateDkim(domain, algorithm)
      notify(`Generated DKIM key ${key.selector} (${key.state})`)
      changed()
    })
  }
  return (
    <Card title="DKIM keys">
      <ErrorText error={keys.error ?? action.error} />
      {unpublished ? (
        <p>
          <button type="button" class="danger" onClick={() => activate(unpublished, true)}>
            Activate {unpublished} anyway
          </button>{' '}
          <span class="muted">Receivers will fail signatures until the record is visible.</span>
        </p>
      ) : null}
      {keys.data === undefined ? (
        <Loading what="DKIM keys" />
      ) : keys.data.length === 0 ? (
        <EmptyState icon="key" inline title={`No DKIM key yet: outgoing mail for ${domain} is not signed.`} />
      ) : (
        <Table label="DKIM keys">
          <thead>
            <tr>
              <th scope="col">Selector</th>
              <th scope="col">Algorithm</th>
              <th scope="col">State</th>
              <th scope="col">Created</th>
              <th scope="col">Record</th>
              {manage ? <th scope="col">Actions</th> : null}
            </tr>
          </thead>
          <tbody>
            {keys.data.map((k) => (
              <tr key={k.selector} data-selector={k.selector} data-state={k.state}>
                <th scope="row" class="mono">
                  {k.selector}
                </th>
                <td>
                  {k.algorithm}
                  {k.bits ? ` (${k.bits})` : ''}
                </td>
                <td>
                  <Badge kind={k.state === 'active' ? 'ok' : k.state === 'pending' ? 'warn' : 'muted'}>{k.state}</Badge>
                  {kept(k) ? <span class="muted"> kept until {formatTime(k.keepUntil)}</span> : null}
                </td>
                <td class="tnum">{formatTime(k.createdAt)}</td>
                <td>
                  <div class="dns-val">
                    <code class="mono break">{k.record.name}</code>
                    <CopyButton text={k.record.value} label={`DKIM ${k.selector} record`} />
                  </div>
                </td>
                {manage ? (
                  <td>
                    <div class="actions">
                      {k.state === 'pending' ? (
                        <button
                          type="button"
                          class="small"
                          disabled={action.busy}
                          onClick={() => activate(k.selector, false)}
                        >
                          Activate
                        </button>
                      ) : null}
                      {k.state !== 'active' && !kept(k) ? (
                        <ConfirmButton
                          label="Delete"
                          confirm={`Delete key ${k.selector}?`}
                          onConfirm={() =>
                            action.run(async () => {
                              await session.onboard.deleteDkim(domain, k.selector)
                              notify(`Deleted DKIM key ${k.selector}`)
                              changed()
                            })
                          }
                        />
                      ) : null}
                    </div>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {manage ? (
        <form class="inline" onSubmit={generate}>
          <label>
            Algorithm
            <select name="algorithm">
              <option value="rsa-sha256">RSA (rsa-sha256)</option>
              <option value="ed25519-sha256">Ed25519 (ed25519-sha256)</option>
            </select>
          </label>
          <button type="submit" disabled={action.busy}>
            {keys.data?.some((k) => k.state === 'active') ? 'Generate new key (pending)' : 'Generate key'}
          </button>
        </form>
      ) : null}
    </Card>
  )
}

const STEP_LABEL: Readonly<Record<Step, string>> = {
  domain: 'Domain',
  dkim: 'DKIM key',
  records: 'DNS records',
  doctor: 'DNS check',
  done: 'Done',
}

export function DomainWizard({ domain }: { domain: string | null }): JSX.Element {
  const { session, access, notify } = useApp()
  const wizard = useMemo(() => new OnboardingWizard(session.directory, session.onboard), [session])
  useEffect(() => {
    if (domain !== null) void wizard.resume(domain)
  }, [wizard, domain])
  const state = useStore(wizard.store, (s) => s)
  const tenants = useLoad(() => (access.operator ? session.directory.tenants() : Promise.resolve([])), [])
  const create = async (e: Event) => {
    const f = formValues(e)
    if (await wizard.create({ name: f.name ?? '', tenant: f.tenant || null, kind: 'local' })) {
      history.replaceState(null, '', formatRoute({ view: 'domains', id: wizard.state.domain, sub: 'setup' }))
      notify(`Domain ${wizard.state.domain} is ready to set up`)
    }
  }
  const current = STEPS.indexOf(state.step)
  return (
    <Page title={state.domain ? `Set up ${state.domain}` : 'Add a domain'}>
      <div class="subbar">
        <Breadcrumb
          parent="Domains"
          href={formatRoute({ view: 'domains' })}
          label="← All domains"
          current={state.domain ? `${state.domain} · Setup` : 'Add domain'}
          mono={state.domain !== null}
        />
      </div>
      <ol class="steps" aria-label="Setup steps">
        {STEPS.map((s, i) => (
          <li
            key={s}
            class={i < current ? 'done' : i === current ? 'current' : ''}
            aria-current={i === current ? 'step' : undefined}
          >
            {STEP_LABEL[s]}
          </li>
        ))}
      </ol>
      <ErrorText error={state.error} />
      {state.step === 'domain' ? (
        domain !== null ? (
          <Loading what={domain} />
        ) : (
          <div class="card">
            <form class="form" onSubmit={create}>
              <label>
                Domain name
                <input
                  name="name"
                  required
                  autofocus
                  placeholder="example.com"
                  autocapitalize="off"
                  spellcheck={false}
                />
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
              <button class="primary" type="submit" disabled={state.busy}>
                Create domain
              </button>
            </form>
          </div>
        )
      ) : null}
      {state.step === 'dkim' && state.domain ? (
        <div class="card">
          <p class="lead">
            Generate a DKIM key so that mail sent as <strong class="mono">{state.domain}</strong> is signed. Its public
            key is one of the records to publish next.
          </p>
          <WizardKeys wizard={wizard} />
          <div class="buttons">
            <button class="primary" type="button" disabled={state.busy} onClick={() => wizard.showRecords()}>
              Next: DNS records
            </button>
          </div>
        </div>
      ) : null}
      {state.step === 'records' && state.domain ? (
        <PublishCard domain={state.domain} onPublished={(report) => wizard.showReport(report)} />
      ) : null}
      {state.step === 'records' ? (
        <div class="card">
          <p class="lead">
            Publish these records at your DNS host, then run the check. Changes can take up to the TTL to appear.
          </p>
          <RecordsTable records={state.records} />
          <div class="buttons">
            <button type="button" onClick={() => wizard.back()}>
              Back
            </button>
            <button class="primary" type="button" disabled={state.busy} onClick={() => wizard.check()}>
              {state.busy ? 'Checking…' : 'Next: check DNS'}
            </button>
          </div>
        </div>
      ) : null}
      {state.step === 'doctor' && state.report ? (
        <div class="card">
          <DoctorTable report={state.report} />
          <div class="buttons">
            <button type="button" onClick={() => wizard.back()}>
              Back
            </button>
            <button type="button" disabled={state.busy} onClick={() => wizard.check()}>
              {state.busy ? 'Checking…' : 'Re-check'}
            </button>
            {state.report.ok ? (
              <button class="primary" type="button" onClick={() => wizard.finish()}>
                Finish
              </button>
            ) : (
              <button type="button" class="danger" onClick={() => wizard.finish(true)}>
                Finish anyway
              </button>
            )}
          </div>
        </div>
      ) : null}
      {state.step === 'done' && state.domain ? (
        <div class="card" role="status">
          <p>
            <strong class="mono">{state.domain}</strong> is set up. Add accounts and aliases for it, and re-run the DNS
            check from the domain page after any DNS change.
          </p>
          <p class="buttons">
            <a class="button primary" href={formatRoute({ view: 'accounts' })}>
              Add accounts
            </a>
            <a class="button" href={formatRoute({ view: 'domains', id: state.domain })}>
              Domain page
            </a>
          </p>
        </div>
      ) : null}
    </Page>
  )
}

function WizardKeys({ wizard }: { wizard: OnboardingWizard }): JSX.Element {
  const keys = useStore(wizard.store, (s) => s.keys)
  const busy = useStore(wizard.store, (s) => s.busy)
  const generate = (e: Event) => {
    void wizard.generateKey((formValues(e).algorithm ?? 'rsa-sha256') as DkimAlgorithm)
  }
  return (
    <>
      {keys.length ? (
        <ul class="keys" aria-label="DKIM keys">
          {keys.map((k) => (
            <li key={k.selector}>
              <Badge kind={k.state === 'active' ? 'ok' : 'warn'}>{k.state}</Badge>{' '}
              <span class="mono">{k.selector}</span> {k.algorithm}
            </li>
          ))}
        </ul>
      ) : null}
      <form class="inline" onSubmit={generate}>
        <label>
          Algorithm
          <select name="algorithm">
            <option value="rsa-sha256">RSA (rsa-sha256)</option>
            <option value="ed25519-sha256">Ed25519 (ed25519-sha256)</option>
          </select>
        </label>
        <button type="submit" disabled={busy}>
          {busy ? 'Generating…' : keys.length ? 'Generate another key' : 'Generate DKIM key'}
        </button>
      </form>
    </>
  )
}
