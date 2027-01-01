import { collator } from 'haraka/i18n'
import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import type { Id } from '../../src/webmail/jmap/types.ts'
import {
  type Action,
  type Condition,
  emptyRule,
  generate,
  movesInto,
  parse,
  type Rule,
} from '../../src/webmail/sieve-rules.ts'
import {
  activateScript,
  deleteScript,
  FILTERS_SCRIPT,
  listScripts,
  mailboxPath,
  type SieveScript,
  saveScript,
  scriptSource,
  snoozedPaths,
  supportsFilters,
  validateScript,
} from '../../src/webmail/state/filters.ts'
import { folderPath } from '../../src/webmail/folders.ts'
import { sortedLabels } from '../../src/webmail/labels.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { useApp, useStore } from './hooks.ts'
import { filters } from './filters.i18n.ts'
import { Icon } from './icons.tsx'
import { Trans, useLocale, useT } from './i18n.tsx'

/** What the editor holds: rules for a script the builder wrote (or a new one), else the raw text. */
interface Editing {
  readonly id?: Id
  readonly name: string
  readonly source: string
  readonly rules: Rule[] | null
}

export function Filters(): JSX.Element {
  const { model, navigate } = useApp()
  const t = useT(filters)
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
        <h2>{t('title')}</h2>
        <p>{t('unsupported')}</p>
      </div>
    )
  if (scripts === null || editing === null) return <p>{status || t('loading')}</p>

  const act = async (working: string, done: string, fn: () => Promise<void>): Promise<void> => {
    setStatus(working)
    try {
      await fn()
      setStatus(done)
    } catch (err) {
      setStatus(errorText(err))
    }
  }
  const save = (source: string, activate: boolean) =>
    act(t('status.saving'), t('status.saving.done'), async () => {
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
        <h2>{t('title')}</h2>
        <p class="muted">
          <Trans
            ns={filters}
            k="intro"
            slots={{
              vacation: (
                <button type="button" class="link" onClick={() => navigate('#/settings/vacation')}>
                  {t('intro.vacation')}
                </button>
              ),
            }}
          />
        </p>
        <table class="scripts" aria-label={t('scripts.label')}>
          <tbody>
            {scripts.map((s) => (
              <tr key={s.id} class={s.id === editing.id ? 'current' : ''}>
                <td>{s.name ?? s.id}</td>
                <td>{s.isActive ? <strong>{t('scripts.active')}</strong> : null}</td>
                <td>
                  <button
                    type="button"
                    aria-label={t('scripts.editLabel', { name: s.name ?? s.id })}
                    onClick={() => act(t('status.opening'), t('status.opening.done'), () => open(s))}
                  >
                    {t('scripts.edit')}
                  </button>{' '}
                  {s.isActive ? (
                    <button
                      type="button"
                      aria-label={t('scripts.turnOffLabel', { name: s.name ?? s.id })}
                      onClick={() =>
                        act(t('status.turningOff'), t('status.turningOff.done'), async () => {
                          await activateScript(model.client, null)
                          await reload(s.id)
                        })
                      }
                    >
                      {t('scripts.turnOff')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      aria-label={t('scripts.turnOnLabel', { name: s.name ?? s.id })}
                      onClick={() =>
                        act(t('status.turningOn'), t('status.turningOn.done'), async () => {
                          await activateScript(model.client, s.id)
                          await reload(s.id)
                        })
                      }
                    >
                      {t('scripts.turnOn')}
                    </button>
                  )}{' '}
                  <button
                    type="button"
                    disabled={s.isActive}
                    aria-label={t('scripts.deleteLabel', { name: s.name ?? s.id })}
                    onClick={() =>
                      act(t('status.deleting'), t('status.deleting.done'), async () => {
                        await deleteScript(model.client, s.id)
                        await reload()
                      })
                    }
                  >
                    {t('scripts.delete')}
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
  const t = useT(filters)
  const [source, setSource] = useState(editing.source)
  const [check, setCheck] = useState('')
  return (
    <form
      class="card"
      aria-label={t('raw.label')}
      onSubmit={(e) => {
        e.preventDefault()
        void onSave(source, true)
      }}
    >
      <h3>{t('raw.title', { name: editing.name })}</h3>
      <p class="muted">{t('raw.note')}</p>
      <textarea
        name="sieve"
        aria-label={t('raw.source')}
        rows={16}
        spellcheck={false}
        value={source}
        onInput={(e) => setSource((e.currentTarget as HTMLTextAreaElement).value)}
      />
      <div class="form-foot">
        <button type="submit" class="primary">
          {t('raw.saveAndTurnOn')}
        </button>
        <button
          type="button"
          onClick={() => {
            validateScript(model.client, source).then(
              (err) => setCheck(err ?? t('raw.valid')),
              (err) => setCheck(errorText(err)),
            )
          }}
        >
          {t('raw.check')}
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
  const t = useT(filters)
  const { model } = useApp()
  const mailboxes = useStore(model.store, (s) => s.mailboxes)
  const blocked = snoozedPaths(mailboxes)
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
      aria-label={t('rules.label')}
      onSubmit={(e) => {
        e.preventDefault()
        void onSave(rules)
      }}
    >
      <h3>{t('rules.title')}</h3>
      {rules.length === 0 ? (
        <div class="empty empty-compact">
          <Icon name="inbox" />
          <p class="empty-title">{t('rules.empty.title')}</p>
          <p class="empty-sub">{t('rules.empty.hint')}</p>
        </div>
      ) : null}
      {rules.map((r, i) => (
        <RuleCard
          key={i}
          rule={r}
          blocked={blocked}
          index={i}
          last={i === rules.length - 1}
          onChange={(x) => set(i, x)}
          onMove={(by) => move(i, by)}
          onRemove={() => setRules(rules.filter((_, j) => j !== i))}
        />
      ))}
      <div class="form-foot">
        <button
          type="button"
          onClick={() => setRules([...rules, emptyRule(t('rule.default', { n: rules.length + 1 }))])}
        >
          {t('rules.add')}
        </button>
        <button type="submit" class="primary" disabled={rules.some((r) => movesInto(r, blocked))}>
          {t('rules.save')}
        </button>
        <button type="button" class="link" onClick={onRaw}>
          {t('rules.editRaw')}
        </button>
      </div>
    </form>
  )
}

const CONDITIONS = [
  ['from', 'condition.from'],
  ['to', 'condition.to'],
  ['subject', 'condition.subject'],
  ['custom', 'condition.custom'],
  ['attachment', 'condition.attachment'],
  ['size', 'condition.size'],
] as const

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

const ACTIONS = [
  ['move', 'action.move'],
  ['read', 'action.read'],
  ['flag', 'action.flag'],
  ['label', 'action.applyLabel'],
  ['redirect', 'action.redirect'],
  ['discard', 'action.discard'],
] as const

function actionOf(kind: Action['kind'], firstLabel: string): Action {
  if (kind === 'move') return { kind, mailbox: 'INBOX' }
  if (kind === 'label') return { kind, slug: firstLabel }
  if (kind === 'redirect') return { kind, address: '', copy: true }
  return { kind }
}

function RuleCard({
  rule,
  blocked,
  index,
  last,
  onChange,
  onMove,
  onRemove,
}: {
  rule: Rule
  blocked: ReadonlySet<string>
  index: number
  last: boolean
  onChange: (r: Rule) => void
  onMove: (by: number) => void
  onRemove: () => void
}): JSX.Element {
  const { model, images } = useApp()
  const t = useT(filters)
  const locale = useLocale()
  const labelDefs = useStore(images.store, (s) => s.settings.labels)
  const labelList = sortedLabels(labelDefs)
  const mailboxes = useStore(model.store, (s) => s.mailboxes)
  // the option's value is the stored path the script names; the label is what the person reads
  const labels = new Map(mailboxes.map((m) => [mailboxPath(mailboxes, m.id), folderPath(m, mailboxes)] as const))
  const folders = [...labels]
    .filter(([path]) => !blocked.has(path))
    .sort((a, b) => collator(locale).compare(a[1], b[1]))
  const value = (e: Event) => (e.currentTarget as HTMLInputElement).value
  const setCondition = (i: number, c: Condition) =>
    onChange({ ...rule, conditions: rule.conditions.map((x, j) => (j === i ? c : x)) })
  const setAction = (i: number, a: Action) =>
    onChange({ ...rule, actions: rule.actions.map((x, j) => (j === i ? a : x)) })
  return (
    <fieldset class="rule" aria-label={t('rule.label', { n: index + 1 })}>
      <legend>
        <input aria-label={t('rule.name')} value={rule.name} onInput={(e) => onChange({ ...rule, name: value(e) })} />
      </legend>
      <label class="check">
        <input
          type="checkbox"
          checked={rule.enabled}
          onChange={(e) => onChange({ ...rule, enabled: (e.currentTarget as HTMLInputElement).checked })}
        />{' '}
        {t('rule.on')}
      </label>
      <label>
        {t('rule.when')}{' '}
        <select
          aria-label={t('rule.match')}
          value={rule.match}
          onChange={(e) => onChange({ ...rule, match: value(e) as 'all' })}
        >
          <option value="all">{t('rule.match.all')}</option>
          <option value="any">{t('rule.match.any')}</option>
        </select>
      </label>
      {movesInto(rule, blocked) ? (
        <p class="field-error" role="alert">
          {t('rule.snoozed')}
        </p>
      ) : null}
      {rule.conditions.map((c, i) => (
        <div class="condition" key={i}>
          <select
            aria-label={t('condition.label')}
            value={c.kind === 'header' ? c.field : c.kind}
            onChange={(e) => setCondition(i, conditionOf(value(e), c))}
          >
            {CONDITIONS.map(([v, key]) => (
              <option key={v} value={v}>
                {t(key)}
              </option>
            ))}
          </select>
          {c.kind === 'header' ? (
            <>
              {c.field === 'custom' ? (
                <input
                  aria-label={t('condition.headerName')}
                  placeholder={t('condition.headerName')}
                  required
                  pattern="[&#92;x21-&#92;x39&#92;x3b-&#92;x7e]+"
                  value={c.name}
                  onInput={(e) => setCondition(i, { ...c, name: value(e) })}
                />
              ) : null}
              <select
                aria-label={t('condition.comparison')}
                value={c.op}
                onChange={(e) => setCondition(i, { ...c, op: value(e) as 'is' })}
              >
                <option value="contains">{t('condition.contains')}</option>
                <option value="is">{t('condition.is')}</option>
              </select>
              <input
                aria-label={t('condition.value')}
                required
                value={c.value}
                onInput={(e) => setCondition(i, { ...c, value: value(e) })}
              />
            </>
          ) : null}
          {c.kind === 'size' ? (
            <>
              <select
                aria-label={t('condition.comparison')}
                value={c.op}
                onChange={(e) => setCondition(i, { ...c, op: value(e) as 'over' })}
              >
                <option value="over">{t('condition.over')}</option>
                <option value="under">{t('condition.under')}</option>
              </select>
              <input
                aria-label={t('condition.sizeLabel')}
                type="number"
                min={0}
                value={c.kb}
                onInput={(e) => setCondition(i, { ...c, kb: Number(value(e)) || 0 })}
              />{' '}
              {t('condition.sizeUnit')}
            </>
          ) : null}
          <button
            type="button"
            aria-label={t('condition.remove')}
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
        {t('condition.add')}
      </button>
      {rule.actions.map((a, i) => (
        <div class="action" key={i}>
          <select
            aria-label={t('action.label')}
            value={a.kind}
            onChange={(e) => setAction(i, actionOf(value(e) as Action['kind'], labelList[0]?.slug ?? ''))}
          >
            {ACTIONS.filter(([v]) => v !== 'label' || labelList.length > 0 || a.kind === 'label').map(([v, key]) => (
              <option key={v} value={v}>
                {t(key)}
              </option>
            ))}
          </select>
          {a.kind === 'label' ? (
            <select
              aria-label={t('action.labelName')}
              value={a.slug}
              onChange={(e) => setAction(i, { ...a, slug: value(e) })}
            >
              {(a.slug in labelDefs ? [] : [a.slug]).map((slug) => (
                <option key={slug} value={slug}>
                  {t('action.labelGone', { slug })}
                </option>
              ))}
              {labelList.map(({ slug, def }) => (
                <option key={slug} value={slug}>
                  {def.name}
                </option>
              ))}
            </select>
          ) : null}
          {a.kind === 'move' ? (
            <select
              aria-label={t('action.folder')}
              value={a.mailbox}
              onChange={(e) => setAction(i, { ...a, mailbox: value(e) })}
            >
              {(labels.has(a.mailbox) ? folders : [[a.mailbox, a.mailbox] as const, ...folders]).map(
                ([path, label]) => (
                  <option key={path} value={path}>
                    {label}
                  </option>
                ),
              )}
            </select>
          ) : null}
          {a.kind === 'redirect' ? (
            <>
              <input
                aria-label={t('action.forwardAddress')}
                type="email"
                required
                value={a.address}
                onInput={(e) => setAction(i, { ...a, address: value(e) })}
              />
              <label class="check">
                <input
                  type="checkbox"
                  checked={a.copy}
                  onChange={(e) => setAction(i, { ...a, copy: (e.currentTarget as HTMLInputElement).checked })}
                />{' '}
                {t('action.keepCopy')}
              </label>
            </>
          ) : null}
          <button
            type="button"
            aria-label={t('action.remove')}
            onClick={() => onChange({ ...rule, actions: rule.actions.filter((_, j) => j !== i) })}
          >
            ×
          </button>
        </div>
      ))}
      <button type="button" onClick={() => onChange({ ...rule, actions: [...rule.actions, { kind: 'flag' }] })}>
        {t('action.add')}
      </button>
      <label class="check">
        <input
          type="checkbox"
          checked={rule.stop}
          onChange={(e) => onChange({ ...rule, stop: (e.currentTarget as HTMLInputElement).checked })}
        />{' '}
        {t('rule.stop')}
      </label>
      <div class="rule-foot">
        <button type="button" disabled={index === 0} onClick={() => onMove(-1)}>
          {t('rule.moveUp')}
        </button>
        <button type="button" disabled={last} onClick={() => onMove(1)}>
          {t('rule.moveDown')}
        </button>
        <button type="button" onClick={onRemove}>
          {t('rule.remove')}
        </button>
      </div>
    </fieldset>
  )
}
