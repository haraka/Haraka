import type { JSX } from 'preact'
import { canonicalDomain, displayDomain } from 'haraka/idna'
import { useEffect, useMemo, useState } from 'preact/hooks'
import { ApiError } from '../../src/admin-ui/api.ts'
import { domainSeverity } from '../../src/admin-ui/dns-status.ts'
import type { Domain } from '../../src/admin-ui/directory.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import { domainPage, domainTabs } from '../../src/admin-ui/domain-tabs.ts'
import { canManageDomains } from '../../src/admin-ui/nav.ts'
import { type DkimAlgorithm, type DkimKey, type DoctorReport, sortKeys } from '../../src/admin-ui/onboard.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { domainName } from '../../src/admin-ui/validate.ts'
import { OnboardingWizard, STEPS, type Step } from '../../src/admin-ui/wizard.ts'
import { adminDns } from '../../src/admin-ui/dns.i18n.ts'
import { BlocklistsCard } from './blocklists.tsx'
import { DomainDmarc } from './dmarc.tsx'
import { DoctorTable, RecordsTable } from './dns.tsx'
import { adminDomains } from './domains.i18n.ts'
import { formValues, useAction, useApp, useLoad, useOnboardRunning, useStore } from './hooks.ts'
import { Trans, useT } from './i18n.tsx'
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
  tabPanelId,
  Tabs,
} from './widgets.tsx'

const KIND = { local: 'kind.local', relay: 'kind.relay', alias: 'kind.alias' } as const

const STATE = { active: 'state.active', pending: 'state.pending', retired: 'state.retired' } as const

function DnsBadge({ domain }: { domain: string }): JSX.Element {
  const t = useT(adminDomains)
  const dns = useT(adminDns)
  const { dns: statuses } = useApp()
  const status = statuses?.find((d) => d.domain === domain)
  if (!status) return <span class="muted">{t('dns.notChecked')}</span>
  const severity = domainSeverity(status)
  const failing = status.checks.filter((c) => c.required && ['missing', 'wrong', 'error'].includes(c.status)).length
  return (
    <a href={formatRoute({ view: 'domains', id: domain, sub: 'dns' })}>
      <Badge kind={severity ?? 'ok'}>
        {severity === 'error'
          ? dns('summary.fix', { count: failing })
          : severity === 'warn'
            ? t('dns.advice')
            : t('dns.ok')}
      </Badge>
    </a>
  )
}

export function Domains(): JSX.Element {
  const t = useT(adminDomains)
  const { session, access, notify, reloadStatus } = useApp()
  const list = useLoad(() => session.directory.domains(), [])
  const action = useAction()
  const manage = canManageDomains(access)
  const onboardRuns = useOnboardRunning()
  return (
    <Page
      title={t('list.title')}
      actions={
        manage ? (
          <a class="button primary" href={formatRoute({ view: 'domains', id: 'new' })}>
            {t('list.add')}
          </a>
        ) : null
      }
    >
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading message={t('list.loading')} />
      ) : list.data.length === 0 ? (
        <EmptyState icon="domains" title={t('list.empty')} detail={t('list.empty.detail')} />
      ) : (
        <Table label={t('list.title')}>
          <thead>
            <tr>
              <th scope="col">{t('col.domain')}</th>
              <th scope="col">{t('col.kind')}</th>
              <th scope="col">{t('col.tenant')}</th>
              <th scope="col">{t('col.dns')}</th>
              <th scope="col">{t('col.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((d) => (
              <tr key={d.name}>
                <th scope="row" class="mono">
                  <a href={formatRoute({ view: 'domains', id: d.name })}>{displayDomain(d.name)}</a>
                </th>
                <td>{d.kind === 'alias' && d.aliasOf ? t('kind.aliasOf', { domain: d.aliasOf }) : t(KIND[d.kind])}</td>
                <td>{d.tenant ?? '—'}</td>
                <td>{d.kind === 'local' ? <DnsBadge domain={d.name} /> : '—'}</td>
                <td>
                  <div class="actions">
                    {manage ? (
                      <>
                        {onboardRuns === false ? null : (
                          <a class="button small" href={formatRoute({ view: 'domains', id: d.name, sub: 'setup' })}>
                            {t('row.setup')}
                          </a>
                        )}
                        <ConfirmButton
                          label={t('action.delete')}
                          confirm={t('delete.confirm', { name: d.name })}
                          onConfirm={() =>
                            action.run(async () => {
                              await session.directory.deleteDomain(d.name)
                              notify(t('delete.done', { name: d.name }))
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

const TAB_LABEL = { overview: 'tab.overview', dns: 'tab.dns', dmarc: 'tab.dmarc' } as const

/** The onboard service serves the DNS check, DKIM keys, publishing and records; without it none of them has a place here. */
function NoOnboard(): JSX.Element {
  const t = useT(adminDomains)
  return (
    <Card title={t('noOnboard.title')}>
      <p class="muted">
        <Trans ns={adminDomains} k="noOnboard.detail" slots={{ service: <code>onboard</code> }} />
      </p>
    </Card>
  )
}

/**
 * A domain's page, in tabs: the overview's settings, the DNS cards, the DMARC reports. `sub` and `item` are the route's
 * (`domainPage`); the warnings link to `dns` with the check to highlight.
 */
export function DomainDetail({
  name,
  sub = null,
  item = null,
}: {
  name: string
  sub?: string | null
  item?: string | null
}): JSX.Element {
  const t = useT(adminDomains)
  const { session, access } = useApp()
  const domain = useLoad(() => session.directory.domain(name), [name])
  const catchAllId = domain.data?.catchAll
  const catchAll = useLoad(
    () => (catchAllId ? session.directory.principal(catchAllId) : Promise.resolve(null)),
    [catchAllId],
  )
  const onboardRuns = useOnboardRunning()
  const manage = canManageDomains(access)
  const page = domainPage(sub, item)
  const local = domain.data ? domain.data.kind === 'local' : page.tab === 'dmarc'
  const tab = page.tab === 'dmarc' && !local ? 'overview' : page.tab
  // a link to /dns lands on its first card, as before the tabs; a tab click keeps the page where it is
  const [tabbed, setTabbed] = useState<string | null>(null)
  const card =
    page.card ??
    (sub === 'dns' && item === null && tabbed !== formatRoute({ view: 'domains', id: name, sub })
      ? 'card-dns-check'
      : null)
  useEffect(() => {
    const main = document.getElementById('main')
    if (!card || !main) return
    // the cards above load on their own, so the page keeps growing until the person takes over
    const scroll = () => document.getElementById(card)?.scrollIntoView({ block: 'start' })
    scroll()
    const growth = new ResizeObserver(scroll)
    growth.observe(main)
    const takeOver = ['wheel', 'touchstart', 'keydown', 'pointerdown']
    const stop = () => growth.disconnect()
    for (const type of takeOver) window.addEventListener(type, stop, { once: true, passive: true })
    return () => {
      growth.disconnect()
      for (const type of takeOver) window.removeEventListener(type, stop)
    }
  }, [card])
  return (
    <Page
      title={displayDomain(canonicalDomain(name) ?? name)}
      actions={
        manage && onboardRuns !== false ? (
          <a class="button" href={formatRoute({ view: 'domains', id: name, sub: 'setup' })}>
            {t('detail.wizard')}
          </a>
        ) : null
      }
    >
      <div class="subbar">
        <Breadcrumb
          parent={t('list.title')}
          href={formatRoute({ view: 'domains' })}
          label={t('detail.all')}
          current={displayDomain(canonicalDomain(name) ?? name)}
          mono
        />
        {domain.data ? (
          <span class="meta-inline">
            <Badge kind="muted">{t(KIND[domain.data.kind])}</Badge>
            <span>
              <Trans
                ns={adminDomains}
                k="detail.tenant"
                slots={{ name: <strong>{domain.data.tenant ?? t('detail.tenant.none')}</strong> }}
              />
            </span>
            {domain.data.catchAll ? (
              <span>
                <Trans
                  ns={adminDomains}
                  k="detail.catchAll"
                  slots={{
                    address: (
                      <strong class="mono">
                        {catchAll.data?.emails[0] ?? catchAll.data?.name ?? domain.data.catchAll}
                      </strong>
                    ),
                  }}
                />
              </span>
            ) : null}
          </span>
        ) : null}
      </div>
      <ErrorText error={domain.error} />
      <Tabs
        label={t('tabs.label')}
        tabs={domainTabs(name, local).map(({ tab: id, href }) => ({ id, href, label: t(TAB_LABEL[id]) }))}
        selected={tab}
        onSelect={setTabbed}
      />
      <div role="tabpanel" id={tabPanelId} aria-labelledby={`tab-${tab}`}>
        {tab === 'overview' ? (
          <OverviewCards
            domain={domain.data}
            catchAll={catchAll.data?.emails[0] ?? catchAll.data?.name ?? domain.data?.catchAll ?? ''}
            onSaved={domain.reload}
          />
        ) : null}
        {tab === 'dns' ? <DnsCards name={name} focus={page.focus} running={onboardRuns} manage={manage} /> : null}
        {tab === 'dmarc' ? (
          domain.data ? (
            <DomainDmarc domain={domain.data} reportId={page.report} onSaved={domain.reload} />
          ) : domain.error ? null : (
            <Loading message={t('detail.loading')} />
          )
        ) : null}
      </div>
    </Page>
  )
}

/** Every card of the domain that is not about DNS or DMARC; what a person may change is as before. */
function OverviewCards({
  domain,
  catchAll,
  onSaved,
}: {
  domain: Domain | undefined
  catchAll: string
  onSaved: () => void
}): JSX.Element | null {
  const t = useT(adminDomains)
  const { access } = useApp()
  const manage = canManageDomains(access)
  if (domain === undefined) return null
  const local = domain.kind === 'local'
  if (!access.operator && !local) return <p class="muted">{t('overview.empty')}</p>
  return (
    <>
      {access.operator ? <TenantCard domain={domain} onSaved={onSaved} /> : null}
      {access.operator ? <RoutingCard domain={domain} onSaved={onSaved} /> : null}
      {local ? <CatchAllCard domain={domain} current={catchAll} manage={manage} onSaved={onSaved} /> : null}
      {local ? <SubaddressCard domain={domain} manage={manage} onSaved={onSaved} /> : null}
      {local ? <LanguageCard domain={domain} manage={manage} onSaved={onSaved} /> : null}
      {local ? <MaskedEmailCard domain={domain} manage={manage} onSaved={onSaved} /> : null}
      {local ? <BookingPagesCard domain={domain} manage={manage} onSaved={onSaved} /> : null}
      {local ? <SwitchCard domain={domain} manage={manage} onSaved={onSaved} field="videoCalls" /> : null}
      {local ? <SwitchCard domain={domain} manage={manage} onSaved={onSaved} field="files" /> : null}
    </>
  )
}

/** The DNS check, DKIM keys, publishing and records: all served by the onboard service. `focus` is the check to highlight. */
function DnsCards({
  name,
  focus,
  running,
  manage,
}: {
  name: string
  focus: string | null
  running: boolean | undefined
  manage: boolean
}): JSX.Element {
  const t = useT(adminDomains)
  if (running === undefined) return <Loading message={t('detail.loading')} />
  if (!running) return <NoOnboard />
  return <OnboardCards name={name} focus={focus} manage={manage} />
}

function OnboardCards({ name, focus, manage }: { name: string; focus: string | null; manage: boolean }): JSX.Element {
  const t = useT(adminDomains)
  const dns = useT(adminDns)
  const { session, reloadStatus } = useApp()
  const records = useLoad(() => session.onboard.records(name), [name])
  const latest = useLoad(() => session.onboard.latestReport(name), [name])
  const [checked, setReport] = useState<DoctorReport | null>(null)
  const report = checked ?? latest.data ?? null
  const check = useAction()
  const showReport = (r: DoctorReport) => {
    setReport(r)
    reloadStatus()
  }
  return (
    <>
      <Card id="card-dns-check" title={dns('doctor.title')}>
        <p>
          <button
            type="button"
            disabled={check.busy}
            onClick={() => check.run(async () => showReport(await session.onboard.doctor(name)))}
          >
            {check.busy ? t('check.busy') : report ? t('check.again') : t('check.run')}
          </button>
        </p>
        <ErrorText error={check.error ?? latest.error} />
        {report ? <DoctorTable report={report} highlight={focus} /> : null}
      </Card>
      <DkimCard domain={name} manage={manage} onChange={records.reload} />
      <PublishCard domain={name} onPublished={showReport} />
      <Card title={t('step.records')}>
        <ErrorText error={records.error} />
        {records.data ? <RecordsTable records={records.data} /> : <Loading message={t('records.loading')} />}
      </Card>
    </>
  )
}

const ROUTING = [
  ['local', 'route.local'],
  ['relay', 'route.relay'],
  ['alias', 'route.alias'],
] as const

/** What the domain does with its mail, and for an alias the domain it delivers to. */
function RoutingFields({
  kind,
  aliasOf,
  onKind,
}: {
  kind: Domain['kind']
  aliasOf?: string | undefined
  onKind: (kind: Domain['kind']) => void
}): JSX.Element {
  const t = useT(adminDomains)
  return (
    <>
      <label>
        {t('route.kind')}
        <select name="kind" value={kind} onChange={(e) => onKind(e.currentTarget.value as Domain['kind'])}>
          {ROUTING.map(([value, label]) => (
            <option key={value} value={value}>
              {t(label)}
            </option>
          ))}
        </select>
      </label>
      {kind === 'alias' ? (
        <label>
          {t('route.aliasOf')}
          <input
            name="aliasOf"
            class="mono"
            required
            defaultValue={aliasOf ?? ''}
            autocapitalize="off"
            spellcheck={false}
            placeholder="example.com"
          />
        </label>
      ) : null}
    </>
  )
}

/** Local, relay or alias (`DomainInfo.kind`): only an operator may change it. The directory replaces the whole domain. */
function RoutingCard({ domain, onSaved }: { domain: Domain; onSaved: () => void }): JSX.Element {
  const t = useT(adminDomains)
  const dns = useT(adminDns)
  const { session, notify } = useApp()
  const action = useAction()
  const [kind, setKind] = useState(domain.kind)
  const [problem, setProblem] = useState<string | null>(null)
  const save = (e: Event) => {
    const typed = formValues(e).aliasOf ?? ''
    const target = kind === 'alias' ? domainName(typed) : undefined
    if (target === null) return setProblem(dns('wizard.invalidName', { name: typed.trim() }))
    setProblem(null)
    const { aliasOf: _old, ...rest } = domain
    void action.run(async () => {
      await session.directory.putDomain({ ...rest, kind, ...(target ? { aliasOf: target } : {}) })
      notify(t('route.saved', { domain: domain.name }))
      onSaved()
    })
  }
  return (
    <Card title={t('route.title')}>
      <ErrorText error={problem ?? action.error} />
      <form class="form" onSubmit={save}>
        <RoutingFields kind={kind} aliasOf={domain.aliasOf} onKind={setKind} />
        <button class="primary" type="submit" disabled={action.busy}>
          {t('save')}
        </button>
      </form>
    </Card>
  )
}

/** The account that gets mail for addresses of the domain nobody holds (`DomainInfo.catchAll`); `current` is its address. */
function CatchAllCard({
  domain,
  current,
  manage,
  onSaved,
}: {
  domain: Domain
  current: string
  manage: boolean
  onSaved: () => void
}): JSX.Element {
  const t = useT(adminDomains)
  const { session, notify } = useApp()
  const action = useAction()
  const { catchAll: _old, ...rest } = domain
  const save = (e: Event) => {
    const typed = (formValues(e).account ?? '').trim()
    void action.run(async () => {
      if (typed === '') return
      const found = await session.directory.findAddress(typed)
      if (found === undefined) throw new Error(t('catchAll.notFound', { address: typed }))
      await session.directory.putDomain({ ...rest, catchAll: found.id })
      notify(t('catchAll.saved', { domain: domain.name }))
      onSaved()
    })
  }
  const clear = () =>
    action.run(async () => {
      await session.directory.putDomain(rest)
      notify(t('catchAll.cleared', { domain: domain.name }))
      onSaved()
    })
  return (
    <Card title={t('catchAll.title')}>
      <ErrorText error={action.error} />
      <form class="form" onSubmit={save}>
        <label>
          {t('catchAll.label')}
          <input
            key={current}
            name="account"
            class="mono"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            defaultValue={current}
            disabled={!manage}
          />
        </label>
        <p class="muted">{t('catchAll.help')}</p>
        {manage ? (
          <div class="buttons">
            <button class="primary" type="submit" disabled={action.busy}>
              {t('save')}
            </button>
            {domain.catchAll ? (
              <button type="button" disabled={action.busy} onClick={clear}>
                {t('catchAll.clear')}
              </button>
            ) : null}
          </div>
        ) : null}
      </form>
    </Card>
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
  const t = useT(adminDomains)
  const { session, notify } = useApp()
  const action = useAction()
  const [serverDefault, setServerDefault] = useState(domain.separators === undefined)
  const save = (e: Event) => {
    const typed = formValues(e).separators ?? ''
    const separators = serverDefault ? undefined : typed
    void action.run(async () => {
      await session.directory.putDomain({ ...domain, separators })
      notify(t('sub.saved', { domain: domain.name }))
      onSaved()
    })
  }
  return (
    <Card title={t('sub.title')}>
      <ErrorText error={action.error} />
      <form class="form" onSubmit={save}>
        <label>
          {t('sub.label')}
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
        <p class="muted">{t('sub.help')}</p>
        <label class="check">
          <input
            type="checkbox"
            checked={serverDefault}
            disabled={!manage}
            onChange={(e) => setServerDefault(e.currentTarget.checked)}
          />{' '}
          {t('sub.unset')}
        </label>
        {manage ? (
          <button class="primary" type="submit" disabled={action.busy}>
            {t('save')}
          </button>
        ) : null}
      </form>
    </Card>
  )
}

/** The tenant that owns the domain (`DomainInfo.tenant`); only an operator may change it. The directory replaces the whole domain, so the form sends it all. */
function TenantCard({ domain, onSaved }: { domain: Domain; onSaved: () => void }): JSX.Element {
  const t = useT(adminDomains)
  const { session, notify } = useApp()
  const action = useAction()
  const tenants = useLoad(() => session.directory.tenants(), [])
  const [choice, setChoice] = useState<string>(domain.tenant ?? '')
  const save = (e: Event) => {
    e.preventDefault()
    void action.run(async () => {
      await session.directory.putDomain({ ...domain, tenant: choice || null })
      notify(t('tenant.saved', { domain: domain.name }))
      onSaved()
    })
  }
  return (
    <Card title={t('tenant.title')}>
      <ErrorText error={action.error ?? tenants.error} />
      <form class="form" onSubmit={save}>
        <label>
          {t('wizard.tenant')}
          <select name="tenant" value={choice} onChange={(e) => setChoice(e.currentTarget.value)}>
            <option value="">{t('wizard.tenant.none')}</option>
            {(tenants.data ?? []).map((tenant) => (
              <option key={tenant.id} value={tenant.id}>
                {tenant.name} ({tenant.id})
              </option>
            ))}
          </select>
        </label>
        <p class="muted">{t('tenant.help')}</p>
        <button class="primary" type="submit" disabled={action.busy}>
          {t('save')}
        </button>
      </form>
    </Card>
  )
}

const LANGUAGES = [
  ['', 'lang.default'],
  ['en', 'lang.en'],
  ['fr-CA', 'lang.fr-CA'],
] as const

/** The language of mail and pages for people of the domain who chose none (`DomainInfo.language`). The directory replaces the whole domain, so the form sends it all. */
function LanguageCard({
  domain,
  manage,
  onSaved,
}: {
  domain: Domain
  manage: boolean
  onSaved: () => void
}): JSX.Element {
  const t = useT(adminDomains)
  const { session, notify } = useApp()
  const action = useAction()
  const [choice, setChoice] = useState<string>(domain.language ?? '')
  const save = (e: Event) => {
    e.preventDefault()
    const { language: _old, ...rest } = domain
    void action.run(async () => {
      await session.directory.putDomain(choice === '' ? rest : { ...rest, language: choice as 'en' | 'fr-CA' })
      notify(t('lang.saved', { domain: domain.name }))
      onSaved()
    })
  }
  return (
    <Card title={t('lang.title')}>
      <ErrorText error={action.error} />
      <form class="form" onSubmit={save}>
        <label>
          {t('lang.label')}
          <select name="language" disabled={!manage} value={choice} onChange={(e) => setChoice(e.currentTarget.value)}>
            {LANGUAGES.map(([value, label]) => (
              <option key={value} value={value}>
                {t(label)}
              </option>
            ))}
          </select>
        </label>
        <p class="muted">{t('lang.help')}</p>
        {manage ? (
          <button class="primary" type="submit" disabled={action.busy}>
            {t('save')}
          </button>
        ) : null}
      </form>
    </Card>
  )
}

const MASKED_CHOICES = [
  ['default', 'masked.default'],
  ['allowed', 'masked.allowed'],
  ['refused', 'masked.refused'],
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
  const t = useT(adminDomains)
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
      notify(t('masked.saved', { domain: domain.name }))
      onSaved()
    })
  }
  return (
    <Card title={t('masked.title')}>
      <ErrorText error={action.error} />
      <form class="form" onSubmit={save}>
        <label>
          {t('masked.label')}
          <select
            name="maskedEmail"
            disabled={!manage}
            value={choice}
            onChange={(e) => setChoice(e.currentTarget.value)}
          >
            {MASKED_CHOICES.map(([value, label]) => (
              <option key={value} value={value}>
                {t(label)}
              </option>
            ))}
          </select>
        </label>
        {manage ? (
          <button class="primary" type="submit" disabled={action.busy}>
            {t('save')}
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
  const t = useT(adminDomains)
  const { session, notify } = useApp()
  const action = useAction()
  const [allowed, setAllowed] = useState(domain.bookingPages !== false)
  const save = (e: Event) => {
    e.preventDefault()
    void action.run(async () => {
      await session.directory.putDomain({ ...domain, bookingPages: allowed ? undefined : false })
      notify(t('booking.saved', { domain: domain.name }))
      onSaved()
    })
  }
  return (
    <Card title={t('booking.title')}>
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
          {t('booking.label')}
        </label>
        {manage ? (
          <button class="primary" type="submit" disabled={action.busy}>
            {t('save')}
          </button>
        ) : null}
      </form>
    </Card>
  )
}

const SWITCH = {
  videoCalls: { title: 'video.title', label: 'video.label', saved: 'video.saved' },
  files: { title: 'files.title', label: 'files.label', saved: 'files.saved' },
} as const

type DomainSwitch = keyof typeof SWITCH

/** A checkbox for a domain setting that is on unless the directory says `false`; saving it on removes the setting. */
function SwitchCard({
  domain,
  manage,
  onSaved,
  field,
}: {
  domain: Domain
  manage: boolean
  onSaved: () => void
  field: DomainSwitch
}): JSX.Element {
  const t = useT(adminDomains)
  const { session, notify } = useApp()
  const action = useAction()
  const [allowed, setAllowed] = useState(domain[field] !== false)
  const save = (e: Event) => {
    e.preventDefault()
    void action.run(async () => {
      await session.directory.putDomain({ ...domain, [field]: allowed ? undefined : false })
      notify(t(SWITCH[field].saved, { domain: domain.name }))
      onSaved()
    })
  }
  return (
    <Card title={t(SWITCH[field].title)}>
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
          {t(SWITCH[field].label)}
        </label>
        {manage ? (
          <button class="primary" type="submit" disabled={action.busy}>
            {t('save')}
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
  const t = useT(adminDomains)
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
        notify(t('dkim.activated', { selector }))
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
      notify(t('dkim.generated', { selector: key.selector, state: t(STATE[key.state]) }))
      changed()
    })
  }
  return (
    <Card title={t('dkim.title')}>
      <ErrorText error={keys.error ?? action.error} />
      {unpublished ? (
        <p>
          <button type="button" class="danger" onClick={() => activate(unpublished, true)}>
            {t('dkim.activateAnyway', { selector: unpublished })}
          </button>{' '}
          <span class="muted">{t('dkim.unpublished')}</span>
        </p>
      ) : null}
      {keys.data === undefined ? (
        <Loading message={t('dkim.loading')} />
      ) : keys.data.length === 0 ? (
        <EmptyState icon="key" inline title={t('dkim.empty', { domain })} />
      ) : (
        <Table label={t('dkim.title')}>
          <thead>
            <tr>
              <th scope="col">{t('col.selector')}</th>
              <th scope="col">{t('col.algorithm')}</th>
              <th scope="col">{t('col.state')}</th>
              <th scope="col">{t('col.created')}</th>
              <th scope="col">{t('col.record')}</th>
              {manage ? <th scope="col">{t('col.actions')}</th> : null}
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
                  <Badge kind={k.state === 'active' ? 'ok' : k.state === 'pending' ? 'warn' : 'muted'}>
                    {t(STATE[k.state])}
                  </Badge>
                  {kept(k) ? <span class="muted"> {t('dkim.kept', { time: formatTime(k.keepUntil) })}</span> : null}
                </td>
                <td class="tnum">{formatTime(k.createdAt)}</td>
                <td>
                  <div class="dns-val">
                    <code class="mono break">{k.record.name}</code>
                    <CopyButton text={k.record.value} label={t('dkim.copy', { selector: k.selector })} />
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
                          {t('dkim.activate')}
                        </button>
                      ) : null}
                      {k.state !== 'active' && !kept(k) ? (
                        <ConfirmButton
                          label={t('action.delete')}
                          confirm={t('dkim.delete.confirm', { selector: k.selector })}
                          onConfirm={() =>
                            action.run(async () => {
                              await session.onboard.deleteDkim(domain, k.selector)
                              notify(t('dkim.deleted', { selector: k.selector }))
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
            {t('col.algorithm')}
            <select name="algorithm">
              <option value="rsa-sha256">RSA (rsa-sha256)</option>
              <option value="ed25519-sha256">Ed25519 (ed25519-sha256)</option>
            </select>
          </label>
          <button type="submit" disabled={action.busy}>
            {keys.data?.some((k) => k.state === 'active') ? t('dkim.generateNew') : t('dkim.generate')}
          </button>
        </form>
      ) : null}
    </Card>
  )
}

const STEP_LABEL = {
  domain: 'step.domain',
  dkim: 'step.dkim',
  records: 'step.records',
  doctor: 'step.doctor',
  done: 'step.done',
} as const satisfies Readonly<Record<Step, string>>

export function DomainWizard({ domain }: { domain: string | null }): JSX.Element {
  const t = useT(adminDomains)
  const { session, access, notify, navigate } = useApp()
  const [kind, setKind] = useState<Domain['kind']>('local')
  const wizard = useMemo(() => new OnboardingWizard(session.directory, session.onboard), [session])
  const onboardRuns = useOnboardRunning()
  useEffect(() => {
    if (domain !== null && onboardRuns) void wizard.resume(domain)
  }, [wizard, domain, onboardRuns])
  const state = useStore(wizard.store, (s) => s)
  const tenants = useLoad(() => (access.operator ? session.directory.tenants() : Promise.resolve([])), [])
  const create = async (e: Event) => {
    const f = formValues(e)
    // a local domain has the DKIM and DNS steps only where the onboard service serves them
    if (kind !== 'local' || onboardRuns === false) {
      const made = await wizard.createRouted({
        name: f.name ?? '',
        tenant: f.tenant || null,
        kind,
        aliasOf: f.aliasOf ?? '',
      })
      if (made === null) return
      notify(t('wizard.created', { domain: made }))
      navigate(formatRoute({ view: 'domains', id: made }))
      return
    }
    if (await wizard.create({ name: f.name ?? '', tenant: f.tenant || null, kind: 'local' })) {
      history.replaceState(null, '', formatRoute({ view: 'domains', id: wizard.state.domain, sub: 'setup' }))
      notify(t('wizard.ready', { domain: wizard.state.domain ?? '' }))
    }
  }
  const current = STEPS.indexOf(state.step)
  const named = state.domain ?? domain
  return (
    <Page title={named ? t('wizard.title', { domain: named }) : t('wizard.titleNew')}>
      <div class="subbar">
        <Breadcrumb
          parent={t('list.title')}
          href={formatRoute({ view: 'domains' })}
          label={t('detail.all')}
          current={named ? t('wizard.crumb', { domain: named }) : t('wizard.crumbNew')}
          mono={named !== null}
        />
      </div>
      <ol class="steps" aria-label={t('wizard.steps')}>
        {STEPS.map((s, i) => (
          <li
            key={s}
            class={i < current ? 'done' : i === current ? 'current' : ''}
            aria-current={i === current ? 'step' : undefined}
          >
            {t(STEP_LABEL[s])}
          </li>
        ))}
      </ol>
      <ErrorText error={state.error} />
      {domain !== null && onboardRuns === false ? <NoOnboard /> : null}
      {state.step === 'domain' ? (
        domain !== null ? (
          state.error === null && onboardRuns !== false ? (
            <Loading message={t('wizard.loading', { domain })} />
          ) : null
        ) : (
          <div class="card">
            <form class="form" onSubmit={create}>
              <label>
                {t('wizard.name')}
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
                  {t('wizard.tenant')}
                  <select name="tenant">
                    <option value="">{t('wizard.tenant.none')}</option>
                    {(tenants.data ?? []).map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name} ({t.id})
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {access.operator ? <RoutingFields kind={kind} onKind={setKind} /> : null}
              <button class="primary" type="submit" disabled={state.busy}>
                {t('wizard.create')}
              </button>
            </form>
          </div>
        )
      ) : null}
      {state.step === 'dkim' && state.domain ? (
        <div class="card">
          <p class="lead">
            <Trans
              ns={adminDomains}
              k="wizard.dkim.lead"
              slots={{ domain: <strong class="mono">{state.domain}</strong> }}
            />
          </p>
          <WizardKeys wizard={wizard} />
          <div class="buttons">
            <button class="primary" type="button" disabled={state.busy} onClick={() => wizard.showRecords()}>
              {t('wizard.next.records')}
            </button>
          </div>
        </div>
      ) : null}
      {state.step === 'records' && state.domain ? (
        <PublishCard domain={state.domain} onPublished={(report) => wizard.showReport(report)} />
      ) : null}
      {state.step === 'records' ? (
        <div class="card">
          <p class="lead">{t('wizard.records.lead')}</p>
          <RecordsTable records={state.records} />
          <div class="buttons">
            <button type="button" onClick={() => wizard.back()}>
              {t('wizard.back')}
            </button>
            <button class="primary" type="button" disabled={state.busy} onClick={() => wizard.check()}>
              {state.busy ? t('check.busy') : t('wizard.next.check')}
            </button>
          </div>
        </div>
      ) : null}
      {state.step === 'doctor' && state.report ? (
        <div class="card">
          <DoctorTable report={state.report} />
          <div class="buttons">
            <button type="button" onClick={() => wizard.back()}>
              {t('wizard.back')}
            </button>
            <button type="button" disabled={state.busy} onClick={() => wizard.check()}>
              {state.busy ? t('check.busy') : t('wizard.recheck')}
            </button>
            {state.report.ok ? (
              <button class="primary" type="button" onClick={() => wizard.finish()}>
                {t('wizard.finish')}
              </button>
            ) : (
              <button type="button" class="danger" onClick={() => wizard.finish(true)}>
                {t('wizard.finishAnyway')}
              </button>
            )}
          </div>
        </div>
      ) : null}
      {state.step === 'done' && state.domain ? (
        <div class="card" role="status">
          <p>
            <Trans ns={adminDomains} k="wizard.done" slots={{ domain: <strong class="mono">{state.domain}</strong> }} />
          </p>
          <p class="buttons">
            <a class="button primary" href={formatRoute({ view: 'accounts' })}>
              {t('wizard.addAccounts')}
            </a>
            <a class="button" href={formatRoute({ view: 'domains', id: state.domain })}>
              {t('wizard.domainPage')}
            </a>
          </p>
        </div>
      ) : null}
    </Page>
  )
}

function WizardKeys({ wizard }: { wizard: OnboardingWizard }): JSX.Element {
  const t = useT(adminDomains)
  const keys = useStore(wizard.store, (s) => s.keys)
  const busy = useStore(wizard.store, (s) => s.busy)
  const generate = (e: Event) => {
    void wizard.generateKey((formValues(e).algorithm ?? 'rsa-sha256') as DkimAlgorithm)
  }
  return (
    <>
      {keys.length ? (
        <ul class="keys" aria-label={t('dkim.title')}>
          {keys.map((k) => (
            <li key={k.selector}>
              <Badge kind={k.state === 'active' ? 'ok' : 'warn'}>{t(STATE[k.state])}</Badge>{' '}
              <span class="mono">{k.selector}</span> {k.algorithm}
            </li>
          ))}
        </ul>
      ) : null}
      <form class="inline" onSubmit={generate}>
        <label>
          {t('col.algorithm')}
          <select name="algorithm">
            <option value="rsa-sha256">RSA (rsa-sha256)</option>
            <option value="ed25519-sha256">Ed25519 (ed25519-sha256)</option>
          </select>
        </label>
        <button type="submit" disabled={busy}>
          {busy ? t('wizard.generating') : keys.length ? t('wizard.generateAnother') : t('wizard.generateKey')}
        </button>
      </form>
    </>
  )
}
