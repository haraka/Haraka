import { formatList } from 'haraka/i18n'
import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import {
  LABEL_COLORS,
  LABEL_ICONS,
  type LabelColor,
  type LabelDef,
  type LabelIcon,
  labelKeyword,
  MAX_LABELS,
  sortedLabels,
} from '../../src/webmail/labels.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { LabelError } from '../../src/webmail/state/labels.ts'
import { askConfirm } from './dialogs.tsx'
import { useApp, useStore } from './hooks.ts'
import { useLocale, useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { labelsText } from './labels.i18n.ts'
import { LabelChip, labelColorName, labelIconName, labelStyle } from './labels.tsx'
import { settingsText } from './settings.i18n.ts'

type Translate = typeof labelsText.t

/** Settings > Labels: the labels, each with the keyword an IMAP client or a Sieve script sees, and a form to add one. */
export function LabelsSettings(): JSX.Element {
  const { labels, images, model } = useApp()
  const t = useT(labelsText)
  const st = useT(settingsText)
  const locale = useLocale()
  const defs = useStore(images.store, (s) => s.settings.labels)
  const [editing, setEditing] = useState<string | null>(null)
  const list = sortedLabels(defs)
  const remove = async (slug: string, def: LabelDef): Promise<void> => {
    try {
      const [count, rules] = await Promise.all([labels.count(slug), labels.usedBy(slug).catch(() => [])])
      const sure = await askConfirm({
        title: t('delete.title', { name: def.name }),
        message: [
          count === 0 ? t('delete.none') : t('delete.messages', { count }),
          ...(rules.length > 0 ? [t('delete.rules', { rules: formatList(locale, rules) })] : []),
        ].join(' '),
        confirm: t('delete.confirm'),
        danger: true,
      })
      if (!sure) return
      await labels.remove(slug)
      model.notify(t('delete.done', { name: def.name }))
    } catch (err) {
      model.notify(errorText(err), true)
    }
  }
  if (!labels.supported)
    return (
      <div class="card">
        <h2>{st('tab.labels')}</h2>
        <p>{t('page.unsupported')}</p>
      </div>
    )
  return (
    <div class="card labels-page">
      <h2>{st('tab.labels')}</h2>
      <p class="muted">{t('page.intro')}</p>
      {list.length === 0 ? <p class="muted">{t('page.none')}</p> : null}
      <ul class="label-list">
        {list.map(({ slug, def }) => (
          <li key={slug} class="label-row" data-label={slug}>
            {editing === slug ? (
              <LabelForm
                initial={def}
                submit={t('save')}
                onDone={() => setEditing(null)}
                save={(next) => labels.update(slug, next)}
              />
            ) : (
              <>
                <LabelChip def={def} />
                <code class="label-keyword" title={t('page.keyword', { value: labelKeyword(slug) })}>
                  {labelKeyword(slug)}
                </code>
                <span class="label-row-actions">
                  <button
                    type="button"
                    class="link"
                    aria-label={t('page.edit', { name: def.name })}
                    onClick={() => setEditing(slug)}
                  >
                    {t('edit')}
                  </button>
                  <button
                    type="button"
                    class="link danger"
                    aria-label={t('page.delete', { name: def.name })}
                    onClick={() => {
                      remove(slug, def).catch(() => {})
                    }}
                  >
                    {t('delete')}
                  </button>
                </span>
              </>
            )}
          </li>
        ))}
      </ul>
      <p class="muted">{t('page.keyword', { value: labelKeyword('name') })}</p>
      <h3>{t('page.new')}</h3>
      {list.length >= MAX_LABELS ? (
        <p class="muted">{t('page.limit', { max: MAX_LABELS })}</p>
      ) : (
        <LabelForm
          key={list.length}
          initial={{ name: '', color: LABEL_COLORS[list.length % LABEL_COLORS.length] as LabelColor, icon: 'tag' }}
          submit={t('add')}
          save={(def) => labels.create(def.name, def.color, def.icon)}
        />
      )}
    </div>
  )
}

/** Name, colour and icon. `save` throws a `LabelError` for a name in use; the form says so and stays. */
function LabelForm({
  initial,
  submit,
  save,
  onDone,
}: {
  initial: LabelDef
  submit: string
  save: (def: LabelDef) => Promise<unknown>
  onDone?: () => void
}): JSX.Element {
  const t = useT(labelsText)
  const [name, setName] = useState(initial.name)
  const [color, setColor] = useState<LabelColor>(initial.color)
  const [icon, setIcon] = useState<LabelIcon>(initial.icon)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const run = async (e: Event): Promise<void> => {
    e.preventDefault()
    if (name.trim() === '' || busy) return
    setBusy(true)
    setError('')
    try {
      await save({ name: name.trim(), color, icon })
      onDone?.()
      if (onDone === undefined) setName('')
    } catch (err) {
      setError(errorOf(err, t, name.trim()))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form class="label-form" onSubmit={run} aria-label={submit}>
      <label class="field">
        <span>{t('name')}</span>
        <input value={name} maxLength={64} required onInput={(e) => setName(e.currentTarget.value)} />
      </label>
      <fieldset class="choice-group">
        <legend>{t('color')}</legend>
        <div class="label-choices">
          {LABEL_COLORS.map((value) => (
            <label key={value} class="label-choice" style={labelStyle(value)} title={t(labelColorName(value))}>
              <input
                type="radio"
                name="color"
                value={value}
                checked={color === value}
                onChange={() => setColor(value)}
              />
              <span class="label-swatch" aria-hidden="true" />
              <span class="vh">{t(labelColorName(value))}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset class="choice-group">
        <legend>{t('icon')}</legend>
        <div class="label-choices">
          {LABEL_ICONS.map((value) => (
            <label key={value} class="label-choice" style={labelStyle(color)} title={t(labelIconName(value))}>
              <input type="radio" name="icon" value={value} checked={icon === value} onChange={() => setIcon(value)} />
              <span class="label-glyph" aria-hidden="true">
                <Icon name={value} />
              </span>
              <span class="vh">{t(labelIconName(value))}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div class="label-preview">
        {name.trim() !== '' ? <LabelChip def={{ name: name.trim(), color, icon }} /> : null}
      </div>
      {error !== '' ? (
        <p class="error" role="alert">
          {error}
        </p>
      ) : null}
      <div class="form-actions">
        <button type="submit" class="primary" disabled={busy || name.trim() === ''}>
          {submit}
        </button>
        {onDone ? (
          <button type="button" onClick={onDone}>
            {t('cancel')}
          </button>
        ) : null}
      </div>
    </form>
  )
}

function errorOf(err: unknown, t: Translate, name: string): string {
  if (err instanceof LabelError)
    return err.reason === 'duplicate' ? t('error.duplicate', { name }) : t('error.limit', { max: MAX_LABELS })
  return errorText(err)
}
