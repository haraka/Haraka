import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { formatAddresses, parseAddresses } from '../../src/webmail/compose.ts'
import type { Identity, VacationResponse } from '../../src/webmail/jmap/types.ts'
import type { RemoteImages, WebmailSettings } from '../../src/webmail/remote-images.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import {
  fromUtcDate,
  getVacation,
  setVacation,
  supportsVacation,
  toUtcDate,
  updateIdentity,
} from '../../src/webmail/state/settings.ts'
import { ShortcutTable } from './dialogs.tsx'
import { MaskedSettings } from './masked.tsx'
import { BookingSettings } from './booking.tsx'
import { ConnectedApps } from './connected-apps.tsx'
import { Filters } from './filters.tsx'
import { LanguageRow } from './language-row.tsx'
import { useApp, useStore } from './hooks.ts'
import { Notifications } from './notifications.tsx'
import { SmimeSettings } from './smime.tsx'
import { DelegationSettings } from './sharing.tsx'
import { getTheme, setTheme, type Theme } from './theme.ts'

const TABS = [
  ['identities', 'Identities & signatures'],
  ['masked', 'Masked addresses'],
  ['booking', 'Booking pages'],
  ['vacation', 'Vacation response'],
  ['appearance', 'Appearance'],
  ['images', 'Remote images'],
  ['notifications', 'Notifications'],
  ['apps', 'Connected apps'],
  ['sessions', 'Sign out everywhere'],
  ['delegation', 'Delegation'],
  ['filters', 'Filters'],
  ['smime', 'S/MIME'],
  ['shortcuts', 'Keyboard shortcuts'],
] as const

export function Settings({ tab }: { tab: string }): JSX.Element {
  const { navigate, smime } = useApp()
  const tabs = TABS.filter(([t]) => t !== 'smime' || smime !== null)
  const current = tabs.find(([t]) => t === tab)?.[0] ?? 'identities'
  return (
    <section class="settings" aria-label="Settings">
      <nav class="settings-tabs">
        {tabs.map(([t, label]) => (
          <button
            key={t}
            type="button"
            class={t === current ? 'current' : ''}
            onClick={() => navigate(`#/settings/${t}`)}
          >
            {label}
          </button>
        ))}
        <button type="button" class="link" onClick={() => navigate('#/')}>
          ← Back to mail
        </button>
      </nav>
      <div class="settings-body">
        {current === 'identities' ? <Identities /> : null}
        {current === 'masked' ? <MaskedSettings /> : null}
        {current === 'booking' ? <BookingSettings /> : null}
        {current === 'vacation' ? <Vacation /> : null}
        {current === 'appearance' ? <Appearance /> : null}
        {current === 'images' ? <RemoteImagesSettings /> : null}
        {current === 'notifications' ? <Notifications /> : null}
        {current === 'apps' ? <ConnectedApps /> : null}
        {current === 'sessions' ? <SignOutEverywhere /> : null}
        {current === 'delegation' ? <DelegationSettings /> : null}
        {current === 'filters' ? <Filters /> : null}
        {current === 'smime' ? <SmimeSettings /> : null}
        {current === 'shortcuts' ? <ShortcutTable /> : null}
      </div>
    </section>
  )
}

function SignOutEverywhere(): JSX.Element {
  const { auth, model } = useApp()
  const [busy, setBusy] = useState(false)
  const run = async (): Promise<void> => {
    if (!window.confirm('Sign out everywhere? You will need to sign in again on every device.')) return
    setBusy(true)
    try {
      await auth.signOutEverywhere()
      window.location.reload()
    } catch (err) {
      model.notify((err as Error).message, true)
      setBusy(false)
    }
  }
  return (
    <div>
      <h2>Sign out everywhere</h2>
      <p class="muted">
        Signs out every browser and device on this account, this one too, disconnects connected apps and revokes app
        passwords. Your password stays. Use it when a device is lost or you think someone else signed in.
      </p>
      <button type="button" class="danger" disabled={busy} onClick={() => void run()}>
        Sign out everywhere
      </button>
    </div>
  )
}

function Identities(): JSX.Element {
  const { model, masked } = useApp()
  const all = useStore(model.store, (s) => s.identities)
  useStore(masked.store, (s) => s.list)
  // another account's addresses belong to its owner; a masked address's follows it (Masked addresses)
  const identities = all.filter((i) => i.accountId === undefined && !masked.isMasked(i.email))
  return (
    <div>
      <h2>Identities & signatures</h2>
      {identities.map((i) => (
        <IdentityForm key={i.id} identity={i} />
      ))}
    </div>
  )
}

function IdentityForm({ identity }: { identity: Identity }): JSX.Element {
  const { model } = useApp()
  const [status, setStatus] = useState('')
  const submit = async (e: Event): Promise<void> => {
    e.preventDefault()
    const f = new FormData(e.currentTarget as HTMLFormElement)
    setStatus('Saving…')
    try {
      await updateIdentity(model.client, identity.id, {
        name: String(f.get('name') ?? ''),
        textSignature: String(f.get('signature') ?? ''),
        replyTo: String(f.get('replyTo') ?? '').trim() ? parseAddresses(String(f.get('replyTo'))) : null,
      })
      await model.loadIdentities()
      setStatus('Saved')
    } catch (err) {
      setStatus(errorText(err))
    }
  }
  return (
    <form class="card" onSubmit={submit} aria-label={`Identity ${identity.email}`}>
      <h3>{identity.email}</h3>
      <label>
        Name
        <input name="name" defaultValue={identity.name} />
      </label>
      <label>
        Reply-To
        <input name="replyTo" defaultValue={formatAddresses(identity.replyTo)} placeholder="optional" />
      </label>
      <label>
        Signature
        <textarea name="signature" rows={4} defaultValue={identity.textSignature} />
      </label>
      <div class="form-foot">
        <button type="submit" class="primary">
          Save
        </button>
        <span class="muted" aria-live="polite">
          {status}
        </span>
      </div>
    </form>
  )
}

function Vacation(): JSX.Element {
  const { model } = useApp()
  const [v, setV] = useState<VacationResponse | null>(null)
  const [status, setStatus] = useState('')
  const supported = supportsVacation(model.client)
  useEffect(() => {
    if (supported) getVacation(model.client).then(setV, (err) => setStatus(errorText(err)))
  }, [model, supported])
  if (!supported) return <p>This server does not offer a vacation response.</p>
  if (v === null) return <p>{status || 'Loading…'}</p>
  const submit = async (e: Event): Promise<void> => {
    e.preventDefault()
    const f = new FormData(e.currentTarget as HTMLFormElement)
    const patch = {
      isEnabled: f.get('enabled') === 'on',
      fromDate: toUtcDate(String(f.get('from') ?? '')),
      toDate: toUtcDate(String(f.get('to') ?? '')),
      subject: String(f.get('subject') ?? '') || null,
      textBody: String(f.get('body') ?? '') || null,
    }
    setStatus('Saving…')
    try {
      await setVacation(model.client, patch)
      setV({ ...v, ...patch })
      setStatus('Saved')
    } catch (err) {
      setStatus(errorText(err))
    }
  }
  return (
    <form class="card" onSubmit={submit} aria-label="Vacation response">
      <h2>Vacation response</h2>
      <label class="check">
        <input type="checkbox" name="enabled" defaultChecked={v.isEnabled} /> Send an automatic reply
      </label>
      <div class="row2">
        <label>
          From
          <input type="datetime-local" name="from" defaultValue={fromUtcDate(v.fromDate)} />
        </label>
        <label>
          Until
          <input type="datetime-local" name="to" defaultValue={fromUtcDate(v.toDate)} />
        </label>
      </div>
      <label>
        Subject
        <input name="subject" defaultValue={v.subject ?? ''} placeholder="Out of office" />
      </label>
      <label>
        Message
        <textarea name="body" rows={6} defaultValue={v.textBody ?? ''} />
      </label>
      <div class="form-foot">
        <button type="submit" class="primary">
          Save
        </button>
        <span class="muted" aria-live="polite">
          {status}
        </span>
      </div>
    </form>
  )
}

function Appearance(): JSX.Element {
  const [theme, set] = useState<Theme>(getTheme())
  return (
    <div class="card">
      <h2>Appearance</h2>
      <LanguageRow />
      {(['system', 'light', 'dark'] as const).map((t) => (
        <label key={t} class="check">
          <input
            type="radio"
            name="theme"
            value={t}
            checked={theme === t}
            onChange={() => {
              setTheme(t)
              set(t)
            }}
          />{' '}
          {t === 'system' ? 'Match the system' : t === 'light' ? 'Light' : 'Dark'}
        </label>
      ))}
    </div>
  )
}

const REMOTE_IMAGE_CHOICES: readonly (readonly [RemoteImages, string])[] = [
  ['ask', 'Ask'],
  ['always', 'Always'],
  ['known', 'From people I know'],
]

function RemoteImagesSettings(): JSX.Element {
  const { images, model } = useApp()
  const settings = useStore(images.store, (s) => s.settings)
  if (!images.supported) return <p>This server does not load remote images.</p>
  const save = (patch: Partial<WebmailSettings>): void => {
    images.save(patch).catch((err) => model.notify(errorText(err), true))
  }
  return (
    <div class="card">
      <h2>Load remote images</h2>
      {REMOTE_IMAGE_CHOICES.map(([value, label]) => (
        <label key={value} class="check">
          <input
            type="radio"
            name="remoteImages"
            value={value}
            checked={settings.remoteImages === value}
            onChange={() => save({ remoteImages: value })}
          />{' '}
          {label}
        </label>
      ))}
      <p class="muted">People you know and the senders below count only for mail that passed sender checks.</p>
      <h3>Always load from</h3>
      {settings.remoteImageSenders.length === 0 ? (
        <p class="muted">None</p>
      ) : (
        <ul class="sender-list">
          {settings.remoteImageSenders.map((address) => (
            <li key={address}>
              <span>{address}</span>
              <button
                type="button"
                class="link danger"
                aria-label={`Remove ${address}`}
                onClick={() => {
                  images.removeSender(address).catch((err) => model.notify(errorText(err), true))
                }}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
