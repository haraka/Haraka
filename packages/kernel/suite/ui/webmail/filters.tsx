import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import type { Id } from '../../src/webmail/jmap/types.ts'
import { type Action, type Condition, emptyRule, generate, parse, type Rule } from '../../src/webmail/sieve-rules.ts'
import {
  activateScript,
  deleteScript,
  FILTERS_SCRIPT,
  listScripts,
  mailboxPath,
  type SieveScript,
  saveScript,
  scriptSource,
  supportsFilters,
  validateScript,
} from '../../src/webmail/state/filters.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { useApp, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'

/** What the editor holds: rules for a script the builder wrote (or a new one), else the raw text. */
interface Editing {
  readonly id?: Id
  readonly name: string
  readonly source: string
  readonly rules: Rule[] | null
}

export function Filters(): JSX.Element {
  const { model, navigate } = useApp()
  const supported = supportsFilters(model.client)
  const [scripts, setScripts] = useState<SieveScript[] | null>(null)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [status, setStatus] = useState('')

  const open = async (s: SieveScript | undefined): Promise<void> => {
    if (s === undefined) {
      setEditing({ name: FILTERS_SCRIPT, source: generate([]), rules: [] })
      return
    }
    const source = await scriptSource(model.client, s)
    setEditing({ id: s.id, name: s.name ?? s.id, source, rules: parse(source) })
  }
  const reload = async (pick?: Id): Promise<void> => {
    const list = await listScripts(model.client)
    setScripts(list)
    const chosen =
      list.find((s) => s.id === pick) ?? list.find((s) => s.isActive) ?? list.find((s) => s.name === FILTERS_SCRIPT)
    await open(chosen)
  }
  useEffect(() => {
    if (supported) reload().catch((err) => setStatus(errorText(err)))
  }, [model, supported])

  if (!supported)
    return (
      <div class="card">
        <h2>Filters</h2>
        <p>Filters need JMAP Sieve (RFC 9661), which this server does not offer.</p>
      </div>
    )
  if (scripts === null || editing === null) return <p>{status || 'Loading…'}</p>

  const act = async (what: string, fn: () => Promise<void>): Promise<void> => {
    setStatus(`${what}…`)
    try {
      await fn()
      setStatus(`${what}: done`)
    } catch (err) {
      setStatus(errorText(err))
    }
  }
  const save = (source: string, activate: boolean) =>
    act('Saving', async () => {
      const id = await saveScript(model.client, {
        ...(editing.id === undefined ? {} : { id: editing.id }),
        name: editing.name,
        source,
        activate,
      })
      await reload(id)
    })

  return (
    <div class="filters">
      <div class="card">
        <h2>Filters</h2>
        <p class="muted">
          Rules run on every message delivered to you. For automatic replies, use the{' '}
          <button type="button" class="link" onClick={() => navigate('#/settings/vacation')}>
            Vacation response
          </button>
          .
        </p>
        <table class="scripts" aria-label="Filter scripts">
          <tbody>
            {scripts.map((s) => (
              <tr key={s.id} class={s.id === editing.id ? 'current' : ''}>
                <td>{s.name ?? s.id}</td>
                <td>{s.isActive ? <strong>Active</strong> : null}</td>
                <td>
                  <button type="button" onClick={() => act('Opening', () => open(s))}>
                    Edit
                  </button>{' '}
                  {s.isActive ? (
                    <button
                      type="button"
                      onClick={() =>
                        act('Turning off', async () => {
                          await activateScript(model.client, null)
                          await reload(s.id)
                        })
                      }
                    >
                      Turn off
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        act('Turning on', async () => {
                          await activateScript(model.client, s.id)
                          await reload(s.id)
                        })
                      }
                    >
                      Turn on
                    </button>
                  )}{' '}
                  <button
                    type="button"
                    disabled={s.isActive}
                    onClick={() =>
                      act('Deleting', async () => {
                        await deleteScript(model.client, s.id)
                        await reload()
                      })
                    }
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <span class="muted" aria-live="polite" role="status">
          {status}
        </span>
      </div>
      {editing.rules === null ? (
        <RawEditor key={editing.id ?? 'new'} editing={editing} onSave={save} />
      ) : (
        <RuleEditor
          key={editing.id ?? 'new'}
          rules={editing.rules}
          onSave={(rules) => save(generate(rules), true)}
          onRaw={() => setEditing({ ...editing, rules: null })}
        />
      )}
    </div>
  )
}

function RawEditor({
  editing,
  onSave,
}: {
  editing: Editing
  onSave: (source: string, activate: boolean) => Promise<void>
}): JSX.Element {
  const { model } = useApp()
  const [source, setSource] = useState(editing.source)
  const [check, setCheck] = useState('')
  return (
    <form
      class="card"
      aria-label="Sieve script"
      onSubmit={(e) => {
        e.preventDefault()
        void onSave(source, true)
      }}
    >
      <h3>Sieve script “{editing.name}”</h3>
      <p class="muted">This script was not made by the rule editor, so it is shown as Sieve (RFC 5228).</p>
      <textarea
        name="sieve"
        aria-label="Sieve source"
        rows={16}
        spellcheck={false}
        value={source}
        onInput={(e) => setSource((e.currentTarget as HTMLTextAreaElement).value)}
      />
      <div class="form-foot">
        <button type="submit" class="primary">
          Save and turn on
        </button>
        <button
          type="button"
          onClick={() => {
            validateScript(model.client, source).then(
              (err) => setCheck(err ?? 'The script is valid'),
              (err) => setCheck(errorText(err)),
            )
          }}
        >
          Check
        </button>
        <span class="muted" aria-live="polite">
          {check}
        </span>
      </div>
    </form>
  )
}

function RuleEditor({
  rules: initial,
  onSave,
  onRaw,
}: {
  rules: Rule[]
  onSave: (rules: Rule[]) => Promise<void>
  onRaw: () => void
}): JSX.Element {
  const [rules, setRules] = useState<Rule[]>(initial)
  const set = (i: number, r: Rule) => setRules(rules.map((x, j) => (j === i ? r : x)))
  const move = (i: number, by: number) => {
    const next = [...rules]
    const [r] = next.splice(i, 1)
    next.splice(i + by, 0, r as Rule)
    setRules(next)
  }
  return (
    <form
      class="card"
      aria-label="Filter rules"
      onSubmit={(e) => {
        e.preventDefault()
        void onSave(rules)
      }}
    >
      <h3>Rules</h3>
      {rules.length === 0 ? (
        <div class="empty empty-compact">
          <Icon name="inbox" />
          <p class="empty-title">No rules yet.</p>
          <p class="empty-sub">Add a rule to sort, flag, or file incoming mail automatically.</p>
        </div>
      ) : null}
      {rules.map((r, i) => (
        <RuleCard
          key={i}
          rule={r}
          index={i}
          last={i === rules.length - 1}
          onChange={(x) => set(i, x)}
          onMove={(by) => move(i, by)}
          onRemove={() => setRules(rules.filter((_, j) => j !== i))}
        />
      ))}
      <div class="form-foot">
        <button type="button" onClick={() => setRules([...rules, emptyRule(`Rule ${rules.length + 1}`)])}>
          Add rule
        </button>
        <button type="submit" class="primary">
          Save filters
        </button>
        <button type="button" class="link" onClick={onRaw}>
          Edit as Sieve
        </button>
      </div>
    </form>
  )
}

const CONDITIONS: readonly [string, string][] = [
  ['from', 'From'],
  ['to', 'To or Cc'],
  ['subject', 'Subject'],
  ['custom', 'Other header'],
  ['attachment', 'Has an attachment'],
  ['size', 'Size'],
]

function conditionOf(kind: string, old: Condition): Condition {
  if (kind === 'attachment') return { kind: 'attachment' }
  if (kind === 'size') return { kind: 'size', op: 'over', kb: old.kind === 'size' ? old.kb : 1024 }
  if (kind === 'custom')
    return {
      kind: 'header',
      field: 'custom',
      name: old.kind === 'header' && old.field === 'custom' ? old.name : '',
      op: old.kind === 'header' ? old.op : 'contains',
      value: old.kind === 'header' ? old.value : '',
    }
  return {
    kind: 'header',
    field: kind as 'from',
    op: old.kind === 'header' ? old.op : 'contains',
    value: old.kind === 'header' ? old.value : '',
  }
}

const ACTIONS: readonly [Action['kind'], string][] = [
  ['move', 'Move to folder'],
  ['read', 'Mark as read'],
  ['flag', 'Flag'],
  ['redirect', 'Forward to'],
  ['discard', 'Delete for ever'],
]

function actionOf(kind: Action['kind']): Action {
  if (kind === 'move') return { kind, mailbox: 'INBOX' }
  if (kind === 'redirect') return { kind, address: '', copy: true }
  return { kind }
}

function RuleCard({
  rule,
  index,
  last,
  onChange,
  onMove,
  onRemove,
}: {
  rule: Rule
  index: number
  last: boolean
  onChange: (r: Rule) => void
  onMove: (by: number) => void
  onRemove: () => void
}): JSX.Element {
  const { model } = useApp()
  const mailboxes = useStore(model.store, (s) => s.mailboxes)
  const folders = [...new Set(mailboxes.map((m) => mailboxPath(mailboxes, m.id)))].sort()
  const value = (e: Event) => (e.currentTarget as HTMLInputElement).value
  const setCondition = (i: number, c: Condition) =>
    onChange({ ...rule, conditions: rule.conditions.map((x, j) => (j === i ? c : x)) })
  const setAction = (i: number, a: Action) =>
    onChange({ ...rule, actions: rule.actions.map((x, j) => (j === i ? a : x)) })
  return (
    <fieldset class="rule" aria-label={`Rule ${index + 1}`}>
      <legend>
        <input aria-label="Rule name" value={rule.name} onInput={(e) => onChange({ ...rule, name: value(e) })} />
      </legend>
      <label class="check">
        <input
          type="checkbox"
          checked={rule.enabled}
          onChange={(e) => onChange({ ...rule, enabled: (e.currentTarget as HTMLInputElement).checked })}
        />{' '}
        On
      </label>
      <label>
        When{' '}
        <select aria-label="Match" value={rule.match} onChange={(e) => onChange({ ...rule, match: value(e) as 'all' })}>
          <option value="all">all of these are true</option>
          <option value="any">any of these is true</option>
        </select>
      </label>
      {rule.conditions.map((c, i) => (
        <div class="condition" key={i}>
          <select
            aria-label="Condition"
            value={c.kind === 'header' ? c.field : c.kind}
            onChange={(e) => setCondition(i, conditionOf(value(e), c))}
          >
            {CONDITIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          {c.kind === 'header' ? (
            <>
              {c.field === 'custom' ? (
                <input
                  aria-label="Header name"
                  placeholder="Header name"
                  required
                  pattern="[&#92;x21-&#92;x39&#92;x3b-&#92;x7e]+"
                  value={c.name}
                  onInput={(e) => setCondition(i, { ...c, name: value(e) })}
                />
              ) : null}
              <select
                aria-label="Comparison"
                value={c.op}
                onChange={(e) => setCondition(i, { ...c, op: value(e) as 'is' })}
              >
                <option value="contains">contains</option>
                <option value="is">is</option>
              </select>
              <input aria-label="Value" value={c.value} onInput={(e) => setCondition(i, { ...c, value: value(e) })} />
            </>
          ) : null}
          {c.kind === 'size' ? (
            <>
              <select
                aria-label="Comparison"
                value={c.op}
                onChange={(e) => setCondition(i, { ...c, op: value(e) as 'over' })}
              >
                <option value="over">is over</option>
                <option value="under">is under</option>
              </select>
              <input
                aria-label="Size in KB"
                type="number"
                min={0}
                value={c.kb}
                onInput={(e) => setCondition(i, { ...c, kb: Number(value(e)) || 0 })}
              />{' '}
              KB
            </>
          ) : null}
          <button
            type="button"
            aria-label="Remove condition"
            onClick={() => onChange({ ...rule, conditions: rule.conditions.filter((_, j) => j !== i) })}
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() =>
          onChange({
            ...rule,
            conditions: [...rule.conditions, { kind: 'header', field: 'subject', op: 'contains', value: '' }],
          })
        }
      >
        Add condition
      </button>
      {rule.actions.map((a, i) => (
        <div class="action" key={i}>
          <select
            aria-label="Action"
            value={a.kind}
            onChange={(e) => setAction(i, actionOf(value(e) as Action['kind']))}
          >
            {ACTIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          {a.kind === 'move' ? (
            <select aria-label="Folder" value={a.mailbox} onChange={(e) => setAction(i, { ...a, mailbox: value(e) })}>
              {(folders.includes(a.mailbox) ? folders : [a.mailbox, ...folders]).map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          ) : null}
          {a.kind === 'redirect' ? (
            <>
              <input
                aria-label="Forward address"
                type="email"
                value={a.address}
                onInput={(e) => setAction(i, { ...a, address: value(e) })}
              />
              <label class="check">
                <input
                  type="checkbox"
                  checked={a.copy}
                  onChange={(e) => setAction(i, { ...a, copy: (e.currentTarget as HTMLInputElement).checked })}
                />{' '}
                Keep a copy
              </label>
            </>
          ) : null}
          <button
            type="button"
            aria-label="Remove action"
            onClick={() => onChange({ ...rule, actions: rule.actions.filter((_, j) => j !== i) })}
          >
            ×
          </button>
        </div>
      ))}
      <button type="button" onClick={() => onChange({ ...rule, actions: [...rule.actions, { kind: 'flag' }] })}>
        Add action
      </button>
      <label class="check">
        <input
          type="checkbox"
          checked={rule.stop}
          onChange={(e) => onChange({ ...rule, stop: (e.currentTarget as HTMLInputElement).checked })}
        />{' '}
        Stop here when this rule matches
      </label>
      <div class="rule-foot">
        <button type="button" disabled={index === 0} onClick={() => onMove(-1)}>
          Move up
        </button>
        <button type="button" disabled={last} onClick={() => onMove(1)}>
          Move down
        </button>
        <button type="button" onClick={onRemove}>
          Remove rule
        </button>
      </div>
    </fieldset>
  )
}
