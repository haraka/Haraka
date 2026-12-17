import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import {
  ACTION_LABEL,
  allowanceText,
  type EgressSource,
  limitsText,
  overrideFromForm,
  overrideScope,
  type ShapingAction,
  type ShapingView,
  warmupText,
} from '../../src/admin-ui/outbound.ts'
import { formValues, type Loaded, useAction, useApp, useLoad } from './hooks.ts'
import { Badge, Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const DURATIONS = [
  ['15m', '15 minutes'],
  ['1h', '1 hour'],
  ['1d', '1 day'],
  ['7d', '7 days'],
  ['30d', '30 days'],
] as const

function sourceState(s: EgressSource): { kind: string; text: string } {
  if (s.quarantined) return { kind: 'error', text: 'Quarantined' }
  if (!s.enabled) return { kind: 'muted', text: 'Disabled' }
  if (s.blocked === 'warmup') return { kind: 'warn', text: 'Warm-up cap reached' }
  if (s.blocked === 'suspended') return { kind: 'warn', text: 'Suspended' }
  return { kind: 'ok', text: 'Sending' }
}

/** The shaping view, or the page that says shaping is off. */
function useShaping(title: string): { view: Loaded<ShapingView | null>; page: JSX.Element | null } {
  const { session } = useApp()
  const view = useLoad(() => session.outbound.view(), [])
  if (view.data === undefined)
    return {
      view,
      page: (
        <Page title={title}>{view.error ? <ErrorText error={view.error} /> : <Loading what="traffic shaping" />}</Page>
      ),
    }
  if (view.data === null)
    return {
      view,
      page: (
        <Page title={title}>
          <EmptyState
            icon="shaping"
            title="Traffic shaping is off."
            detail="Set [shaping] enabled = true in outbound.ini to use egress pools and shaping."
          />
        </Page>
      ),
    }
  return { view, page: null }
}

export function Egress(): JSX.Element {
  const { session, notify } = useApp()
  const { view, page } = useShaping('Egress IPs')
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
      notify(`Quarantined ${q.source}`)
      view.reload()
    })
  const quarantined = new Set(v.sources.filter((s) => s.quarantined).map((s) => s.name))
  return (
    <Page
      title="Egress IPs"
      actions={
        <button type="button" onClick={view.reload}>
          Refresh
        </button>
      }
    >
      <p class="muted">
        The addresses outbound mail leaves from, their pools and warm-up. A quarantined source sends nothing; its pools
        send from their other members.
        {v.workers > 1 ? ` Sent counts are those of the worker that answered (one of ${v.workers}).` : ''}
      </p>
      <ErrorText error={view.error ?? action.error} />
      <Table label="Egress sources">
        <thead>
          <tr>
            <th scope="col">Source</th>
            <th scope="col">Address</th>
            <th scope="col">EHLO name</th>
            <th scope="col">State</th>
            <th scope="col">Warm-up</th>
            <th scope="col">Today</th>
            <th scope="col">Quarantine</th>
            <th scope="col">Actions</th>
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
                <td class="mono">{s.address ?? 'system'}</td>
                <td class="mono">{s.ehlo ?? '—'}</td>
                <td>
                  <Badge kind={state.kind}>{state.text}</Badge>
                </td>
                <td>{s.warmup ? warmupText(s.warmup) : '—'}</td>
                <td class="tnum">
                  {allowanceText(s)}; {s.sent.day} sent
                </td>
                <td class="break">
                  {s.quarantined
                    ? `${s.quarantined.reason || 'no reason given'} (until ${formatTime(s.quarantined.until)})`
                    : '—'}
                </td>
                <td>
                  <div class="actions">
                    {s.quarantined ? (
                      <ConfirmButton
                        label="Restore"
                        class="small"
                        confirm={`Send from ${s.name} again?`}
                        onConfirm={() =>
                          action.run(async () => {
                            const n = await session.outbound.restore(s.name)
                            notify(`Restored ${s.name} (${n} quarantine${n === 1 ? '' : 's'} ended)`)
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
      <Card title="Pools">
        <Table label="Pools">
          <thead>
            <tr>
              <th scope="col">Pool</th>
              <th scope="col">Members (weight)</th>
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
                    .map((m) => `${m.source} ×${m.weight}${quarantined.has(m.source) ? ' (quarantined)' : ''}`)
                    .join(', ')}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Card title="Quarantine a source">
        <form class="form" onSubmit={ask}>
          <label>
            Source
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
            Reason
            <input name="reason" autocomplete="off" maxLength={200} placeholder="Listed on Spamhaus SBL" />
          </label>
          <label>
            For
            <select name="duration">
              {DURATIONS.map(([value, label]) => (
                <option key={value} value={value} selected={value === '1d'}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {asking ? (
            <p class="confirm">
              <span class="confirm-prompt">
                Stop sending from {asking.source}? Its pools send from their other members.
              </span>
              <span class="confirm-actions">
                <button type="button" class="danger-solid small" onClick={quarantine}>
                  Confirm
                </button>
                <button type="button" class="small" onClick={() => setAsking(null)}>
                  Cancel
                </button>
              </span>
            </p>
          ) : (
            <button type="submit" class="danger" disabled={action.busy}>
              Quarantine
            </button>
          )}
        </form>
      </Card>
      {v.sites.length ? (
        <Card title="Busy sites">
          <Table label="Busy sites">
            <thead>
              <tr>
                <th scope="col">Site</th>
                <th scope="col" class="num">
                  Connections
                </th>
                <th scope="col">Domains</th>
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

const ACTIONS = Object.keys(ACTION_LABEL) as ShapingAction[]

export function Shaping(): JSX.Element {
  const { session, notify, now } = useApp()
  const { view, page } = useShaping('Shaping')
  const action = useAction()
  const [kind, setKind] = useState<ShapingAction>('throttle')
  if (page) return page
  const v = view.data as ShapingView
  const t = now()
  const add = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const request = overrideFromForm(formValues(e))
    void action.run(async () => {
      const o = await session.outbound.addOverride(request)
      form.reset()
      setKind('throttle')
      notify(`${ACTION_LABEL[o.action]}: ${overrideScope(o)} until ${formatTime(o.expiresAt)}`)
      view.reload()
    })
  }
  return (
    <Page
      title="Shaping"
      actions={
        <button type="button" onClick={view.reload}>
          Refresh
        </button>
      }
    >
      <p class="muted">
        Live overrides of the shaping rules: automation rules add them when a provider pushes back, and operators add
        them by hand. Each ends by itself; clearing one ends it on every worker and host now.
      </p>
      <ErrorText error={view.error ?? action.error} />
      {v.overrides.length === 0 ? (
        <EmptyState icon="shaping" title="No live overrides." />
      ) : (
        <Table label="Live overrides">
          <thead>
            <tr>
              <th scope="col">Override</th>
              <th scope="col">Applies to</th>
              <th scope="col">Limits</th>
              <th scope="col">Origin</th>
              <th scope="col">Reason</th>
              <th scope="col">Ends</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {v.overrides.map((o) => (
              <tr key={o.id} data-override={o.id}>
                <th scope="row">{ACTION_LABEL[o.action]}</th>
                <td class="mono break">{overrideScope(o)}</td>
                <td>{limitsText(o.set)}</td>
                <td class="mono">
                  {o.rule === 'admin' ? 'Operator' : `${o.rule}${o.triggers > 1 ? ` ×${o.triggers}` : ''}`}
                </td>
                <td class="break">{o.reason || '—'}</td>
                <td class="tnum" title={formatTime(o.expiresAt)}>
                  {relativeTime(o.expiresAt, t)}
                </td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label="Clear"
                      class="small"
                      confirm={`End this override for ${overrideScope(o)} now?`}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.outbound.clearOverride(o.id)
                          notify(`Cleared ${ACTION_LABEL[o.action].toLowerCase()} for ${overrideScope(o)}`)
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
      <Card title="Add an override">
        <form class="form" onSubmit={add}>
          <label>
            Override
            <select
              name="action"
              value={kind}
              onChange={(e) => setKind((e.currentTarget as HTMLSelectElement).value as ShapingAction)}
            >
              {ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {ACTION_LABEL[a]}
                </option>
              ))}
            </select>
          </label>
          {kind !== 'suspend_site' ? (
            <label>
              Source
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
              Site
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
                Max connections
                <input name="maxConnections" inputMode="numeric" size={5} />
              </label>
              <label>
                Max message rate
                <input name="maxMessageRate" autocomplete="off" placeholder="100/m" />
              </label>
              <label>
                Max connection rate
                <input name="maxConnectionRate" autocomplete="off" placeholder="10/s" />
              </label>
            </>
          ) : null}
          <label>
            For
            <select name="duration">
              {DURATIONS.map(([value, label]) => (
                <option key={value} value={value} selected={value === '1h'}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Reason
            <input name="reason" autocomplete="off" maxLength={200} />
          </label>
          <button type="submit" disabled={action.busy}>
            Add override
          </button>
        </form>
      </Card>
    </Page>
  )
}
