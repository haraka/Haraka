import type { JSX } from 'preact'
import { displayAddress } from 'haraka/idna/display'
import { useEffect, useState } from 'preact/hooks'
import { listDate } from '../../src/webmail/format.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { type MaskedEmail, type MaskedState, maskedLabel } from '../../src/webmail/state/masked.ts'
import { askConfirm } from './dialogs.tsx'
import { useApp, useStore } from './hooks.ts'
import { useT } from './i18n.tsx'
import { masked as ns } from './masked.i18n.ts'
import { copyText } from './menu.tsx'

const STATE_WORDS = {
  pending: 'state.pending',
  enabled: 'state.enabled',
  disabled: 'state.disabled',
  deleted: 'state.deleted',
} as const satisfies Readonly<Record<MaskedState, string>>

/** Settings → Masked addresses: make one, copy it, switch it off or on, delete it. */
export function MaskedSettings(): JSX.Element {
  const { masked, model } = useApp()
  const t = useT(ns)
  const list = useStore(masked.store, (s) => s.list)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    masked.load().catch((err) => model.notify(errorText(err), true))
  }, [masked, model])
  if (!masked.supported) return <p>{t('unsupported')}</p>
  const run = async (p: Promise<unknown>): Promise<void> => {
    setBusy(true)
    try {
      await p
    } catch (err) {
      model.notify(errorText(err), true)
    } finally {
      setBusy(false)
    }
  }
  const create = (e: Event): void => {
    e.preventDefault()
    const form = e.currentTarget as HTMLFormElement
    const f = new FormData(form)
    const description = String(f.get('description') ?? '').trim()
    const forDomain = String(f.get('forDomain') ?? '').trim()
    void run(
      masked.create({ description, ...(forDomain && { forDomain }) }).then((m) => {
        form.reset()
        return copyText(m.email, (text, error) => model.notify(text, error), 'New address')
      }),
    )
  }
  return (
    <div>
      <h2>{t('title')}</h2>
      <form class="card masked-new" onSubmit={create} aria-label={t('new.label')}>
        <div class="row2">
          <label>
            {t('new.description')}
            <input name="description" maxLength={255} placeholder={t('new.description.hint')} />
          </label>
          <label>
            {t('new.site')}
            <input name="forDomain" maxLength={255} placeholder="https://example.com" />
          </label>
        </div>
        <div class="form-foot">
          <button type="submit" class="primary" disabled={busy}>
            {t('new.create')}
          </button>
        </div>
      </form>
      {list.length === 0 ? <p class="muted">{t('empty')}</p> : null}
      <ul class="masked-list">
        {list.map((m) => (
          <MaskedRow key={m.id} m={m} busy={busy} run={run} />
        ))}
      </ul>
    </div>
  )
}

function MaskedRow({
  m,
  busy,
  run,
}: {
  m: MaskedEmail
  busy: boolean
  run: (p: Promise<unknown>) => Promise<void>
}): JSX.Element {
  const { masked, model } = useApp()
  const t = useT(ns)
  const label = maskedLabel(m)
  const set = (state: MaskedState) => void run(masked.setState(m.id, state))
  return (
    <li class={`masked-row ${m.state}`} aria-label={m.email}>
      <div class="masked-main">
        <span class="masked-email">{displayAddress(m.email)}</span>
        <button
          type="button"
          class="link small"
          aria-label={t('row.copyLabel', { address: m.email })}
          onClick={() => void copyText(m.email, (text, error) => model.notify(text, error), 'Address')}
        >
          {t('row.copy')}
        </button>
      </div>
      <div class="masked-meta">
        {label === m.email ? null : <strong>{label}</strong>}
        <span class="chip" data-state={m.state}>
          {t(STATE_WORDS[m.state])}
        </span>
        <span class="muted small">
          {m.lastMessageAt
            ? t('row.createdLast', { created: listDate(m.createdAt), last: listDate(m.lastMessageAt) })
            : t('row.createdNone', { created: listDate(m.createdAt) })}
        </span>
      </div>
      <div class="masked-actions">
        {m.state === 'enabled' || m.state === 'pending' ? (
          <button
            type="button"
            disabled={busy}
            aria-label={t('row.disableLabel', { address: m.email })}
            onClick={() => set('disabled')}
          >
            {t('row.disable')}
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            aria-label={t('row.enableLabel', { address: m.email })}
            onClick={() => set('enabled')}
          >
            {t('row.enable')}
          </button>
        )}
        {m.state === 'deleted' ? null : (
          <button
            type="button"
            class="danger"
            disabled={busy}
            aria-label={t('row.deleteLabel', { address: m.email })}
            onClick={async () => {
              const sure = await askConfirm({
                title: t('row.deleteTitle', { address: m.email }),
                message: t('row.deleteMessage'),
                confirm: t('row.delete'),
                danger: true,
              })
              if (sure) set('deleted')
            }}
          >
            {t('row.delete')}
          </button>
        )}
      </div>
    </li>
  )
}
