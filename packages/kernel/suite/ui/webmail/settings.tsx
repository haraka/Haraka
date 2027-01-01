import type { JSX } from 'preact'
import { displayAddress } from 'haraka/idna/display'
import type { Translator } from 'haraka/i18n'
import { formatList } from 'haraka/i18n'
import { useEffect, useRef, useState } from 'preact/hooks'
import { formatAddresses, invalidAddresses, parseAddresses } from '../../src/webmail/compose.ts'
import { htmlToText } from '../../src/webmail/format.ts'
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
import { ACCENTS, type Appearance as Prefs, DENSITIES, PANES, THEMES } from '../../src/webmail/appearance.ts'
import { appearance, setAppearance } from './appearance.ts'
import { CHOICE_LABEL } from './appearance-labels.ts'
import { AccountHint } from './account-hint.tsx'
import { askConfirm, ShortcutTable } from './dialogs.tsx'
import { MaskedSettings } from './masked.tsx'
import { BookingSettings } from './booking.tsx'
import { ConnectedApps } from './connected-apps.tsx'
import { Filters } from './filters.tsx'
import { LabelsSettings } from './labels-settings.tsx'
import { cleanSignature } from './html-clean.ts'
import { LanguageRow } from './language-row.tsx'
import { useApp, useStore } from './hooks.ts'
import { Notifications } from './notifications.tsx'
import { SmimeSettings } from './smime.tsx'
import { useLocale, useT } from './i18n.tsx'
import { RichEditor } from './rich-editor.tsx'
import { settingsText } from './settings.i18n.ts'
import { DelegationSettings } from './sharing.tsx'
import { shell } from './shell.i18n.ts'
import { COMPOSE_WINDOW_LABEL, COMPOSE_WINDOWS, composeWindowChoice, setComposeWindow } from './theme.ts'

const TABS = [
  ['identities', 'tab.identities'],
  ['masked', 'tab.masked'],
  ['booking', 'tab.booking'],
  ['vacation', 'tab.vacation'],
  ['appearance', 'tab.appearance'],
  ['labels', 'tab.labels'],
  ['images', 'tab.images'],
  ['notifications', 'tab.notifications'],
  ['apps', 'tab.apps'],
  ['sessions', 'tab.sessions'],
  ['delegation', 'tab.delegation'],
  ['filters', 'tab.filters'],
  ['smime', 'tab.smime'],
  ['shortcuts', 'tab.shortcuts'],
] as const

/** The pages of Settings; the one for S/MIME only where the server offers it. */
export const settingsTabs = (smime: unknown): readonly (typeof TABS)[number][] =>
  TABS.filter(([id]) => id !== 'smime' || smime !== null)

/** What a form's status line shows: a message of the catalog, or the text of an error. */
type Status = '' | 'saving' | 'saved' | { readonly error: string }

function statusText(t: Translator<typeof settingsText.en>['t'], status: Status): string {
  if (status === '') return ''
  if (status === 'saving') return t('saving')
  if (status === 'saved') return t('saved')
  return status.error
}

export function Settings({ tab }: { tab: string }): JSX.Element {
  const { navigate, smime } = useApp()
  const t = useT(settingsText)
  const tabs = settingsTabs(smime)
  const current = tabs.find(([id]) => id === tab)?.[0] ?? 'identities'
  return (
    <section class="settings" aria-label={t('settings')}>
      <nav class="settings-tabs" aria-label={t('tabs')}>
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            class={id === current ? 'current' : ''}
            aria-current={id === current ? 'page' : undefined}
            onClick={() => navigate(`#/settings/${id}`)}
          >
            {t(label)}
          </button>
        ))}
        <button type="button" class="link" onClick={() => navigate('#/')}>
          {t('back')}
        </button>
      </nav>
      <div class="settings-body">
        {current === 'identities' ? <Identities /> : null}
        {current === 'masked' ? <MaskedSettings /> : null}
        {current === 'booking' ? <BookingSettings /> : null}
        {current === 'vacation' ? <Vacation /> : null}
        {current === 'appearance' ? <Appearance /> : null}
        {current === 'labels' ? <LabelsSettings /> : null}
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
  const t = useT(settingsText)
  const [busy, setBusy] = useState(false)
  const run = async (): Promise<void> => {
    const sure = await askConfirm({
      title: t('signout.title'),
      message: t('signout.message'),
      confirm: t('tab.sessions'),
      danger: true,
    })
    if (!sure) return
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
      <h2>{t('tab.sessions')}</h2>
      <p class="muted">{t('signout.help')}</p>
      <AccountHint />
      <button type="button" class="danger" disabled={busy} onClick={() => void run()}>
        {t('tab.sessions')}
      </button>
    </div>
  )
}

function Identities(): JSX.Element {
  const { model, masked } = useApp()
  const t = useT(settingsText)
  const all = useStore(model.store, (s) => s.identities)
  useStore(masked.store, (s) => s.list)
  // another account's addresses belong to its owner; a masked address's follows it (Masked addresses)
  const identities = all.filter((i) => i.accountId === undefined && !masked.isMasked(i.email))
  return (
    <div>
      <h2>{t('tab.identities')}</h2>
      {identities.map((i) => (
        <IdentityForm key={i.id} identity={i} />
      ))}
    </div>
  )
}

function IdentityForm({ identity }: { identity: Identity }): JSX.Element {
  const { model } = useApp()
  const t = useT(settingsText)
  const locale = useLocale()
  const [status, setStatus] = useState<Status>('')
  const html = useRef<string | null>(null)
  const submit = async (e: Event): Promise<void> => {
    e.preventDefault()
    const f = new FormData(e.currentTarget as HTMLFormElement)
    const bcc = String(f.get('bcc') ?? '')
    const bad = invalidAddresses(bcc)
    if (bad.length > 0)
      return setStatus({ error: t('identity.bcc.invalid', { count: bad.length, list: formatList(locale, bad) }) })
    // an unedited editor reports nothing: the stored signature stays
    const rich = html.current === null ? null : cleanSignature(html.current)
    setStatus('saving')
    try {
      await updateIdentity(model.client, identity.id, {
        name: String(f.get('name') ?? ''),
        textSignature: String(f.get('signature') ?? ''),
        ...(rich === null ? {} : { htmlSignature: htmlToText(rich).trim() === '' ? '' : rich }),
        replyTo: String(f.get('replyTo') ?? '').trim() ? parseAddresses(String(f.get('replyTo'))) : null,
        bcc: bcc.trim() ? parseAddresses(bcc) : null,
      })
      await model.loadIdentities()
      setStatus('saved')
    } catch (err) {
      setStatus({ error: errorText(err) })
    }
  }
  return (
    <form class="card" onSubmit={submit} aria-label={t('identity.label', { address: identity.email })}>
      <h3>{displayAddress(identity.email)}</h3>
      <label>
        {t('identity.name')}
        <input name="name" defaultValue={identity.name} />
      </label>
      <label>
        {t('identity.replyTo')}
        <input name="replyTo" defaultValue={formatAddresses(identity.replyTo)} placeholder={t('identity.optional')} />
      </label>
      <label>
        {t('identity.bcc')}
        <input name="bcc" defaultValue={formatAddresses(identity.bcc)} placeholder={t('identity.optional')} />
      </label>
      <label>
        {t('identity.signature')}
        <textarea name="signature" rows={4} defaultValue={identity.textSignature} />
      </label>
      <div class="rich-field">
        <span>{t('identity.htmlSignature')}</span>
        <RichEditor
          label={t('identity.htmlSignature')}
          initial={cleanSignature(identity.htmlSignature)}
          onChange={(h) => {
            html.current = h
          }}
        />
      </div>
      <div class="form-foot">
        <button type="submit" class="primary">
          {t('save')}
        </button>
        <span class="muted" aria-live="polite">
          {statusText(t, status)}
        </span>
      </div>
    </form>
  )
}

function Vacation(): JSX.Element {
  const { model } = useApp()
  const t = useT(settingsText)
  const [v, setV] = useState<VacationResponse | null>(null)
  const [status, setStatus] = useState<Status>('')
  const supported = supportsVacation(model.client)
  useEffect(() => {
    if (supported) getVacation(model.client).then(setV, (err) => setStatus({ error: errorText(err) }))
  }, [model, supported])
  if (!supported) return <p>{t('vacation.unsupported')}</p>
  if (v === null) return <p>{statusText(t, status) || t('loading')}</p>
  const submit = async (e: Event): Promise<void> => {
    e.preventDefault()
    const f = new FormData(e.currentTarget as HTMLFormElement)
    const [from, to] = [String(f.get('from') ?? ''), String(f.get('to') ?? '')]
    if (from !== '' && to !== '' && to < from) return setStatus({ error: t('vacation.range') })
    const patch = {
      isEnabled: f.get('enabled') === 'on',
      fromDate: toUtcDate(from),
      toDate: toUtcDate(to),
      subject: String(f.get('subject') ?? '') || null,
      textBody: String(f.get('body') ?? '') || null,
    }
    setStatus('saving')
    try {
      await setVacation(model.client, patch)
      setV({ ...v, ...patch })
      setStatus('saved')
    } catch (err) {
      setStatus({ error: errorText(err) })
    }
  }
  return (
    <form class="card" onSubmit={submit} aria-label={t('tab.vacation')} noValidate>
      <h2>{t('tab.vacation')}</h2>
      <label class="check">
        <input type="checkbox" name="enabled" defaultChecked={v.isEnabled} /> {t('vacation.enabled')}
      </label>
      <div class="row2">
        <label>
          {t('vacation.from')}
          <input type="datetime-local" name="from" defaultValue={fromUtcDate(v.fromDate)} />
        </label>
        <label>
          {t('vacation.until')}
          <input type="datetime-local" name="to" defaultValue={fromUtcDate(v.toDate)} />
        </label>
      </div>
      <label>
        {t('vacation.subject')}
        <input name="subject" defaultValue={v.subject ?? ''} placeholder={t('vacation.subjectExample')} />
      </label>
      <label>
        {t('vacation.message')}
        <textarea name="body" rows={6} defaultValue={v.textBody ?? ''} />
      </label>
      <div class="form-foot">
        <button type="submit" class="primary">
          {t('save')}
        </button>
        <span class="muted" aria-live="polite">
          {statusText(t, status)}
        </span>
      </div>
    </form>
  )
}

const ACCENT_LABEL = {
  blue: 'accent.blue',
  violet: 'accent.violet',
  teal: 'accent.teal',
  green: 'accent.green',
  rose: 'accent.rose',
  orange: 'accent.orange',
} as const satisfies Record<(typeof ACCENTS)[number], string>

/** One group of radio buttons for a preference; the labels come from the shell's catalog, shared with the quick menu. */
function RadioGroup<K extends keyof typeof CHOICE_LABEL>({
  legend,
  name,
  values,
  label,
  help,
}: {
  legend: string
  name: K
  values: readonly Prefs[K][]
  label: (value: Prefs[K]) => string
  help?: string
}): JSX.Element {
  const current = useStore(appearance, (a) => a[name])
  return (
    <fieldset class="choice-group">
      <legend>{legend}</legend>
      {values.map((value) => (
        <label key={value} class="check">
          <input
            type="radio"
            name={name}
            value={value}
            checked={current === value}
            onChange={() => setAppearance({ [name]: value })}
          />{' '}
          {label(value)}
        </label>
      ))}
      {help === undefined ? null : <p class="muted">{help}</p>}
    </fieldset>
  )
}

/** Stored on this device only (`theme.ts`), so it is not part of the account's appearance. */
function ComposeWindowChoices(): JSX.Element {
  const t = useT(settingsText)
  const current = useStore(composeWindowChoice, (s) => s.choice)
  return (
    <fieldset class="choice-group">
      <legend>{t('appearance.composeWindow')}</legend>
      {COMPOSE_WINDOWS.map((value) => (
        <label key={value} class="check">
          <input
            type="radio"
            name="composeWindow"
            value={value}
            checked={current === value}
            onChange={() => setComposeWindow(value)}
          />{' '}
          {t(COMPOSE_WINDOW_LABEL[value])}
        </label>
      ))}
      <p class="muted">{t('appearance.composeWindow.help')}</p>
    </fieldset>
  )
}

function Appearance(): JSX.Element {
  const t = useT(settingsText)
  const sh = useT(shell)
  const accent = useStore(appearance, (a) => a.accent)
  const preview = useStore(appearance, (a) => a.preview)
  const avatars = useStore(appearance, (a) => a.avatars)
  return (
    <div class="card">
      <h2>{t('tab.appearance')}</h2>
      <LanguageRow />
      <RadioGroup
        legend={sh('appearance.theme')}
        name="theme"
        values={THEMES}
        label={(v) => sh(CHOICE_LABEL.theme[v])}
      />
      <fieldset class="choice-group">
        <legend>{t('appearance.accent')}</legend>
        <div class="accent-choices">
          {ACCENTS.map((value) => (
            <label key={value} class="accent-choice">
              <input
                type="radio"
                name="accent"
                value={value}
                checked={accent === value}
                onChange={() => setAppearance({ accent: value })}
              />
              <span class="accent-swatch" data-accent={value} aria-hidden="true" />
              <span class="accent-name">{t(ACCENT_LABEL[value])}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <RadioGroup
        legend={sh('appearance.density')}
        name="density"
        values={DENSITIES}
        label={(v) => sh(CHOICE_LABEL.density[v])}
        help={t('appearance.density.help')}
      />
      <RadioGroup
        legend={sh('appearance.pane')}
        name="pane"
        values={PANES}
        label={(v) => sh(CHOICE_LABEL.pane[v])}
        help={t('appearance.pane.help')}
      />
      <ComposeWindowChoices />
      <fieldset class="choice-group">
        <legend>{t('appearance.list')}</legend>
        <label class="check">
          <input
            type="checkbox"
            checked={preview}
            onChange={(e) => setAppearance({ preview: e.currentTarget.checked })}
          />{' '}
          {t('appearance.preview')}
        </label>
        <label class="check">
          <input
            type="checkbox"
            checked={avatars}
            onChange={(e) => setAppearance({ avatars: e.currentTarget.checked })}
          />{' '}
          {t('appearance.avatars')}
        </label>
      </fieldset>
      <p class="muted">{t('theme.hint')}</p>
    </div>
  )
}

const REMOTE_IMAGE_CHOICES = [
  ['ask', 'images.ask'],
  ['always', 'images.always'],
  ['known', 'images.known'],
] as const satisfies readonly (readonly [RemoteImages, string])[]

function RemoteImagesSettings(): JSX.Element {
  const { images, model } = useApp()
  const t = useT(settingsText)
  const settings = useStore(images.store, (s) => s.settings)
  const [, redraw] = useState(0)
  if (!images.supported) return <p>{t('images.unsupported')}</p>
  const save = (patch: Partial<WebmailSettings>): void => {
    images.save(patch).catch((err) => {
      model.notify(errorText(err), true)
      // the browser already checked the clicked radio; a render puts the checked state back to the saved value
      redraw((n) => n + 1)
    })
  }
  return (
    <div class="card">
      <h2>{t('images.title')}</h2>
      {REMOTE_IMAGE_CHOICES.map(([value, label]) => (
        <label key={value} class="check">
          <input
            type="radio"
            name="remoteImages"
            value={value}
            checked={settings.remoteImages === value}
            onChange={() => save({ remoteImages: value })}
          />{' '}
          {t(label)}
        </label>
      ))}
      <p class="muted">{t('images.help')}</p>
      <h3>{t('images.senders')}</h3>
      {settings.remoteImageSenders.length === 0 ? (
        <p class="muted">{t('images.none')}</p>
      ) : (
        <ul class="sender-list">
          {settings.remoteImageSenders.map((address) => (
            <li key={address}>
              <span>{address}</span>
              <button
                type="button"
                class="link danger"
                aria-label={t('images.removeLabel', { address })}
                onClick={() => {
                  images.removeSender(address).catch((err) => model.notify(errorText(err), true))
                }}
              >
                {t('images.remove')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
