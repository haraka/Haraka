import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import {
  actionLabel,
  addedText,
  allowanceText,
  clearedText,
  type EgressSource,
  limitsText,
  overrideFromForm,
  overrideScope,
  SHAPING_ACTIONS,
  type ShapingAction,
  type ShapingView,
  warmupText,
} from '../../src/admin-ui/outbound.ts'
import { adminEgress } from '../../src/admin-ui/outbound.i18n.ts'
import { adminNav } from '../../src/admin-ui/nav.i18n.ts'
import { adminOperations } from '../../src/admin-ui/operations.i18n.ts'
import { adminCore } from './core.i18n.ts'
import { formValues, type Loaded, useAction, useApp, useLoad } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Badge, Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const DURATIONS = [
  ['15m', 'duration.15m'],
  ['1h', 'duration.1h'],
  ['1d', 'duration.1d'],
  ['7d', 'duration.7d'],
  ['30d', 'duration.30d'],
] as const

function sourceState(s: EgressSource): {
  kind: string
  text: 'state.quarantined' | 'state.disabled' | 'state.warmup' | 'state.suspended' | 'state.sending'
} {
  if (s.quarantined) return { kind: 'error', text: 'state.quarantined' }
  if (!s.enabled) return { kind: 'muted', text: 'state.disabled' }
  if (s.blocked === 'warmup') return { kind: 'warn', text: 'state.warmup' }
  if (s.blocked === 'suspended') return { kind: 'warn', text: 'state.suspended' }
  return { kind: 'ok', text: 'state.sending' }
}

/** The shaping view, or the page that says shaping is off. */
function useShaping(title: string): { view: Loaded<ShapingView | null>; page: JSX.Element | null } {
  const { session } = useApp()
  const t = useT(adminEgress)
  const view = useLoad(() => session.outbound.view(), [])
  if (view.data === undefined)
    return {
      view,
      page: (
        <Page title={title}>{view.error ? <ErrorText error={view.error} /> : <Loading message={t('loading')} />}</Page>
      ),
    }
  if (view.data === null)
    return {
      view,
      page: (
        <Page title={title}>
          <EmptyState icon="shaping" title={t('off.title')} detail={t('off.detail')} />
        </Page>
      ),
    }
  return { view, page: null }
}

export function Egress(): JSX.Element {
  const { session, notify } = useApp()
  const t = useT(adminEgress)
  const ops = useT(adminOperations)
  const nav = useT(adminNav)
  const core = useT(adminCore)
  const { view, page } = useShaping(nav('section.egress'))
  const action = useAction()
  const [asking, setAsking] = useState<{ source: string; reason: string; duration: string } | null>(null)
  if (page) return page
  const v = view.data as ShapingView
  const ask = (e: Event) => {
    const f = formValues(e)
    setAsking({ source: f.source ?? '', reason: f.reason?.trim() ?? '', duration: f.duration ?? '1d' })
  }
  const quarantine = () =>
    action.run(async () => {
      const q = asking as { source: string; reason: string; duration: string }
      setAsking(null)
      await session.outbound.quarantine(q.source, { reason: q.reason, duration: q.duration })
      notify(t('quarantine.done', { source: q.source }))
      view.reload()
    })
  const quarantined = new Set(v.sources.filter((s) => s.quarantined).map((s) => s.name))
  return (
    <Page
      title={nav('section.egress')}
      actions={
        <button type="button" onClick={view.reload}>
          {ops('refresh')}
        </button>
      }
    >
      <p class="muted">
        {t('intro')}
        {v.workers > 1 ? <> {t('intro.workers', { count: v.workers })}</> : null}
      </p>
      <ErrorText error={view.error ?? action.error} />
      <Table label={t('sources.label')}>
        <thead>
          <tr>
            <th scope="col">{t('col.source')}</th>
            <th scope="col">{t('col.address')}</th>
            <th scope="col">{t('col.ehlo')}</th>
            <th scope="col">{ops('state')}</th>
            <th scope="col">{t('col.warmup')}</th>
            <th scope="col">{t('col.today')}</th>
            <th scope="col">{t('col.quarantine')}</th>
            <th scope="col">{ops('actions')}</th>
          </tr>
        </thead>
        <tbody>
          {v.sources.map((s) => {
            const state = sourceState(s)
            return (
              <tr key={s.name} data-source={s.name}>
                <th scope="row" class="mono">
                  {s.name}
                </th>
                <td class="mono">{s.address ?? t('address.system')}</td>
                <td class="mono">{s.ehlo ?? '—'}</td>
                <td>
                  <Badge kind={state.kind}>{t(state.text)}</Badge>
                </td>
                <td>{s.warmup ? warmupText(s.warmup) : '—'}</td>
                <td class="tnum">{t('today', { allowance: allowanceText(s), count: s.sent.day })}</td>
                <td class="break">
                  {s.quarantined
                    ? s.quarantined.reason
                      ? t('quarantine.until', { reason: s.quarantined.reason, time: formatTime(s.quarantined.until) })
                      : t('quarantine.untilNoReason', { time: formatTime(s.quarantined.until) })
                    : '—'}
                </td>
                <td>
                  <div class="actions">
                    {s.quarantined ? (
                      <ConfirmButton
                        label={t('restore')}
                        class="small"
                        confirm={t('restore.confirm', { source: s.name })}
                        onConfirm={() =>
                          action.run(async () => {
                            const n = await session.outbound.restore(s.name)
                            notify(t('restore.done', { source: s.name, count: n }))
                            view.reload()
                          })
                        }
                      />
                    ) : null}
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </Table>
      <Card title={t('pools.title')}>
        <Table label={t('pools.title')}>
          <thead>
            <tr>
              <th scope="col">{t('col.pool')}</th>
              <th scope="col">{t('col.members')}</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(v.pools).map(([name, members]) => (
              <tr key={name}>
                <th scope="row" class="mono">
                  {name}
                </th>
                <td class="mono">
                  {members
                    .map((m) =>
                      t(quarantined.has(m.source) ? 'pool.memberQuarantined' : 'pool.member', {
                        source: m.source,
                        weight: m.weight,
                      }),
                    )
                    .join(', ')}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Card title={t('quarantine.title')}>
        <form class="form" onSubmit={ask}>
          <label>
            {t('col.source')}
            <select name="source">
              {v.sources
                .filter((s) => !s.quarantined)
                .map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            {ops('reason')}
            <input name="reason" autocomplete="off" maxLength={200} placeholder={t('quarantine.placeholder')} />
          </label>
          <label>
            {t('quarantine.for')}
            <select name="duration">
              {DURATIONS.map(([value, label]) => (
                <option key={value} value={value} selected={value === '1d'}>
                  {ops(label)}
                </option>
              ))}
            </select>
          </label>
          {asking ? (
            <p class="confirm">
              <span class="confirm-prompt">{t('quarantine.ask', { source: asking.source })}</span>
              <span class="confirm-actions">
                <button type="button" class="danger-solid small" onClick={quarantine}>
                  {core('action.confirm')}
                </button>
                <button type="button" class="small" onClick={() => setAsking(null)}>
                  {core('action.cancel')}
                </button>
              </span>
            </p>
          ) : (
            <button type="submit" class="danger" disabled={action.busy}>
              {t('quarantine.submit')}
            </button>
          )}
        </form>
      </Card>
      {v.sites.length ? (
        <Card title={t('sites.title')}>
          <Table label={t('sites.title')}>
            <thead>
              <tr>
                <th scope="col">{t('col.site')}</th>
                <th scope="col" class="num">
                  {t('col.connections')}
                </th>
                <th scope="col">{t('col.domains')}</th>
              </tr>
            </thead>
            <tbody>
              {v.sites.map((s) => (
                <tr key={s.site}>
                  <th scope="row" class="mono break">
                    {s.site}
                  </th>
                  <td class="num">{s.active}</td>
                  <td class="mono break">{s.domains.join(', ') || '—'}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      ) : null}
    </Page>
  )
}

export function Shaping(): JSX.Element {
  const { session, notify, now } = useApp()
  const t = useT(adminEgress)
  const ops = useT(adminOperations)
  const nav = useT(adminNav)
  const { view, page } = useShaping(nav('section.shaping'))
  const action = useAction()
  const [kind, setKind] = useState<ShapingAction>('throttle')
  if (page) return page
  const v = view.data as ShapingView
  const at = now()
  const add = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const request = overrideFromForm(formValues(e))
    void action.run(async () => {
      const o = await session.outbound.addOverride(request)
      form.reset()
      setKind('throttle')
      notify(addedText(o))
      view.reload()
    })
  }
  return (
    <Page
      title={nav('section.shaping')}
      actions={
        <button type="button" onClick={view.reload}>
          {ops('refresh')}
        </button>
      }
    >
      <p class="muted">{t('shaping.intro')}</p>
      <ErrorText error={view.error ?? action.error} />
      {v.overrides.length === 0 ? (
        <EmptyState icon="shaping" title={t('overrides.empty')} />
      ) : (
        <Table label={t('overrides.label')}>
          <thead>
            <tr>
              <th scope="col">{t('col.override')}</th>
              <th scope="col">{t('col.appliesTo')}</th>
              <th scope="col">{t('col.limits')}</th>
              <th scope="col">{t('col.origin')}</th>
              <th scope="col">{ops('reason')}</th>
              <th scope="col">{t('col.ends')}</th>
              <th scope="col">{ops('actions')}</th>
            </tr>
          </thead>
          <tbody>
            {v.overrides.map((o) => (
              <tr key={o.id} data-override={o.id}>
                <th scope="row">{actionLabel(o.action)}</th>
                <td class="mono break">{overrideScope(o)}</td>
                <td>{limitsText(o.set)}</td>
                <td class="mono">
                  {o.rule === 'admin'
                    ? t('origin.operator')
                    : o.triggers > 1
                      ? t('origin.times', { rule: o.rule, count: o.triggers })
                      : o.rule}
                </td>
                <td class="break">{o.reason || '—'}</td>
                <td class="tnum" title={formatTime(o.expiresAt)}>
                  {relativeTime(o.expiresAt, at)}
                </td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label={t('clear')}
                      class="small"
                      confirm={t('clear.confirm', { scope: overrideScope(o) })}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.outbound.clearOverride(o.id)
                          notify(clearedText(o))
                          view.reload()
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
      <Card title={t('add.title')}>
        <form class="form" onSubmit={add}>
          <label>
            {t('col.override')}
            <select
              name="action"
              value={kind}
              onChange={(e) => setKind((e.currentTarget as HTMLSelectElement).value as ShapingAction)}
            >
              {SHAPING_ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {actionLabel(a)}
                </option>
              ))}
            </select>
          </label>
          {kind !== 'suspend_site' ? (
            <label>
              {t('col.source')}
              <select name="source">
                {v.sources.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {kind !== 'suspend_source' ? (
            <label>
              {t('col.site')}
              <input name="site" required autocomplete="off" list="shaping-sites" placeholder="google" />
              <datalist id="shaping-sites">
                {v.sites.map((s) => (
                  <option key={s.site} value={s.site} />
                ))}
              </datalist>
            </label>
          ) : null}
          {kind === 'throttle' ? (
            <>
              <label>
                {t('add.maxConnections')}
                <input name="maxConnections" inputMode="numeric" size={5} />
              </label>
              <label>
                {t('add.maxMessageRate')}
                <input name="maxMessageRate" autocomplete="off" placeholder="100/m" />
              </label>
              <label>
                {t('add.maxConnectionRate')}
                <input name="maxConnectionRate" autocomplete="off" placeholder="10/s" />
              </label>
            </>
          ) : null}
          <label>
            {t('quarantine.for')}
            <select name="duration">
              {DURATIONS.map(([value, label]) => (
                <option key={value} value={value} selected={value === '1h'}>
                  {ops(label)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {ops('reason')}
            <input name="reason" autocomplete="off" maxLength={200} />
          </label>
          <button type="submit" disabled={action.busy}>
            {t('add.submit')}
          </button>
        </form>
      </Card>
    </Page>
  )
}
