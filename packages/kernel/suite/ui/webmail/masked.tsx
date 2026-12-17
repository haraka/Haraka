import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { listDate } from '../../src/webmail/format.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { type MaskedEmail, type MaskedState, maskedLabel } from '../../src/webmail/state/masked.ts'
import { useApp, useStore } from './hooks.ts'
import { copyText } from './menu.tsx'

const STATE_WORDS: Readonly<Record<MaskedState, string>> = {
  pending: 'Pending',
  enabled: 'Enabled',
  disabled: 'Disabled: mail goes to Trash',
  deleted: 'Deleted: mail is refused',
}

/** Settings → Masked addresses: make one, copy it, switch it off or on, delete it. */
export function MaskedSettings(): JSX.Element {
  const { masked, model } = useApp()
  const list = useStore(masked.store, (s) => s.list)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    masked.load().catch((err) => model.notify(errorText(err), true))
  }, [masked, model])
  if (!masked.supported) return <p>This server does not offer masked addresses.</p>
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
      <h2>Masked addresses</h2>
      <form class="card masked-new" onSubmit={create} aria-label="New masked address">
        <div class="row2">
          <label>
            Label
            <input name="description" maxLength={255} placeholder="What it is for" />
          </label>
          <label>
            Site
            <input name="forDomain" maxLength={255} placeholder="https://example.com" />
          </label>
        </div>
        <div class="form-foot">
          <button type="submit" class="primary" disabled={busy}>
            Create
          </button>
        </div>
      </form>
      {list.length === 0 ? <p class="muted">No masked addresses yet.</p> : null}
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
  const label = maskedLabel(m)
  const set = (state: MaskedState) => void run(masked.setState(m.id, state))
  return (
    <li class={`masked-row ${m.state}`} aria-label={m.email}>
      <div class="masked-main">
        <span class="masked-email">{m.email}</span>
        <button
          type="button"
          class="link small"
          onClick={() => void copyText(m.email, (text, error) => model.notify(text, error), 'Address')}
        >
          Copy
        </button>
      </div>
      <div class="masked-meta">
        {label === m.email ? null : <strong>{label}</strong>}
        <span class="chip" data-state={m.state}>
          {STATE_WORDS[m.state]}
        </span>
        <span class="muted small">
          Created {listDate(m.createdAt)} ·{' '}
          {m.lastMessageAt ? `last message ${listDate(m.lastMessageAt)}` : 'no mail yet'}
        </span>
      </div>
      <div class="masked-actions">
        {m.state === 'enabled' || m.state === 'pending' ? (
          <button type="button" disabled={busy} onClick={() => set('disabled')}>
            Disable
          </button>
        ) : (
          <button type="button" disabled={busy} onClick={() => set('enabled')}>
            Enable
          </button>
        )}
        {m.state === 'deleted' ? null : (
          <button
            type="button"
            class="danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm(`Delete ${m.email}? Mail to it will be refused.`)) set('deleted')
            }}
          >
            Delete
          </button>
        )}
      </div>
    </li>
  )
}
