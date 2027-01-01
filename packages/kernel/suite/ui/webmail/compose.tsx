import type { JSX } from 'preact'
import { addressKey, displayAddress } from 'haraka/idna/display'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { mondayMorning, sendTime, tomorrowMorning } from '../../src/webmail/schedule.ts'
import { compose } from '../../src/webmail/compose.i18n.ts'
import { maxDelayedSend } from '../../src/webmail/state/mail.ts'
import { type ContactCard, collectContacts, mergeCards } from '../../src/webmail/contacts.ts'
import { formatSize } from '../../src/webmail/format.ts'
import type { Identity } from '../../src/webmail/jmap/types.ts'
import type { ComposeController } from '../../src/webmail/state/compose.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { useApp, useStore } from './hooks.ts'
import { recipients } from '../../src/webmail/compose.ts'
import { AddressInput } from './address-input.tsx'
import { setComposeMode } from './theme.ts'
import { RichEditor } from './rich-editor.tsx'
import { useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { SmimeOptions } from './smime.tsx'
import { type BodyView, readTextarea, restoreTextarea } from './body-view.ts'

const NO_SMIME = { sign: false, encrypt: false }

/** Where the user was in the body when the pane closed: an undone send reopens there. */
const bodyViews = new WeakMap<ComposeController, BodyView>()

/** The From menu's value for "New masked address". */
const NEW_MASKED = '#new-masked'

/** What a docked window adds to the pane: the buttons that fold and expand it, and the keyboard focus it is asked to take. */
export interface DockProps {
  readonly minimized: boolean
  readonly focused: boolean
  /** Rises when the window is asked to take the keyboard focus. */
  readonly request: number
  readonly onMinimize: () => void
  readonly onRestore: () => void
  readonly onExpand: () => void
}

export function ComposePane({
  c,
  id,
  dock,
  onClose,
  onSend,
  onFollow,
}: {
  c: ComposeController
  /** The window's id; the keys find the window of an event by it. */
  id: number
  dock?: DockProps
  onClose: () => void
  onSend: () => void
  onFollow: () => void
}): JSX.Element {
  const { model, masked } = useApp()
  const t = useT(compose)
  const s = useStore(c.store, (x) => x)
  const identities = useStore(model.store, (x) => x.identities)
  useStore(masked.store, (x) => x.list)
  const [showCc, setShowCc] = useState(s.draft.cc !== '' || s.draft.bcc !== '')
  useEffect(() => {
    if (s.draft.bcc !== '') setShowCc(true)
  }, [s.draft.bcc])
  const [dragging, setDragging] = useState(false)
  const files = useRef<HTMLInputElement>(null)
  const first = useRef<HTMLInputElement>(null)
  const body = useRef<HTMLTextAreaElement>(null)
  const root = useRef<HTMLElement>(null)

  const restore = useRef(bodyViews.get(c)).current
  const rich = s.draft.html !== undefined && s.draft.html !== null
  const startedRich = useRef(rich).current
  const rememberBody = (): void => {
    if (body.current !== null) bodyViews.set(c, readTextarea(body.current))
  }
  // A layout effect: after a paint, it would pull the focus from a field already being typed in.
  useLayoutEffect(() => {
    const el = body.current
    if (restore !== undefined && el !== null) restoreTextarea(el, restore)
    else if (s.draft.to === '') first.current?.focus()
    else {
      el?.focus()
      el?.setSelectionRange(0, 0)
    }
  }, [])

  const asked = useRef(dock?.request)
  useEffect(() => {
    if (dock === undefined || dock.request === asked.current) return
    asked.current = dock.request
    if (!dock.focused) return
    const field =
      s.draft.to === '' ? first.current : root.current?.querySelector<HTMLElement>('.compose-body, .rich-body')
    field?.focus()
  }, [dock?.request])

  const [cards, setCards] = useState<readonly ContactCard[]>([])
  useEffect(() => {
    model.contactCards().then(setCards, () => {})
  }, [model])
  const contacts = useMemo(
    () =>
      mergeCards(collectContacts(model.emails.values(), new Set(identities.map((i) => addressKey(i.email)))), cards),
    [model, identities, cards],
  )

  const field = (name: 'subject') => ({
    value: s.draft[name],
    onInput: (e: Event) => c.update({ [name]: (e.currentTarget as HTMLInputElement).value }),
  })

  const newMasked = async (): Promise<void> => {
    const m = await masked.create()
    const identity = model.state.identities.find((i) => i.email === m.email)
    if (identity) c.update({ identityId: identity.id })
    model.notify(t('masked.sending', { address: m.email }))
  }

  const fromLabel = (i: Identity): string =>
    [
      i.name && i.name !== i.email ? `${i.name} <${displayAddress(i.email)}>` : displayAddress(i.email),
      i.accountId === undefined ? '' : t('from.shared'),
      masked.isMasked(i.email) ? t('from.masked') : '',
    ]
      .filter(Boolean)
      .join(' ')

  const addFiles = (list: FileList | null | undefined): void => {
    for (const f of Array.from(list ?? [])) c.attach(f, f.name).catch(() => {})
  }

  const title = s.draft.subject || t('pane.title.new')
  const minimized = dock?.minimized === true
  const content = (
    <>
      <div class="compose-fields">
        {identities.length > 1 || masked.supported ? (
          <label>
            <span>{t('field.from')}</span>
            <select
              value={s.draft.identityId ?? ''}
              onChange={(e) => {
                const value = e.currentTarget.value
                if (value !== NEW_MASKED) c.update({ identityId: value })
                else {
                  e.currentTarget.value = s.draft.identityId ?? ''
                  newMasked().catch((err) => model.notify(errorText(err), true))
                }
              }}
            >
              {identities.map((i) => (
                <option key={i.id} value={i.id}>
                  {fromLabel(i)}
                </option>
              ))}
              {masked.supported ? <option value={NEW_MASKED}>{t('from.new-masked')}</option> : null}
            </select>
          </label>
        ) : null}
        <div class="field">
          <span>{t('field.to')}</span>
          <AddressInput
            name="to"
            label={t('field.to')}
            value={s.draft.to}
            contacts={contacts}
            onChange={(to) => c.update({ to })}
            inputRef={(el) => {
              first.current = el
            }}
          />
          {!showCc ? (
            <button type="button" class="link" onClick={() => setShowCc(true)}>
              {t('field.ccbcc')}
            </button>
          ) : null}
        </div>
        {showCc ? (
          <>
            <div class="field">
              <span>{t('field.cc')}</span>
              <AddressInput
                name="cc"
                label={t('field.cc')}
                value={s.draft.cc}
                contacts={contacts}
                onChange={(cc) => c.update({ cc })}
              />
            </div>
            <div class="field">
              <span>{t('field.bcc')}</span>
              <AddressInput
                name="bcc"
                label={t('field.bcc')}
                value={s.draft.bcc}
                contacts={contacts}
                onChange={(bcc) => c.update({ bcc })}
              />
            </div>
          </>
        ) : null}
        <label>
          <span>{t('field.subject')}</span>
          <input type="text" name="subject" {...field('subject')} />
        </label>
        <SmimeOptions
          value={s.draft.smime ?? NO_SMIME}
          from={c.identity()?.email ?? ''}
          to={recipients(s.draft)}
          onChange={(smime) => c.update({ smime })}
        />
      </div>
      {rich ? (
        <RichEditor
          initial={s.draft.html ?? ''}
          onChange={(html, text) => c.update({ html, body: text })}
          restore={startedRich ? restore : undefined}
          onView={(view) => bodyViews.set(c, view)}
        />
      ) : (
        <textarea
          ref={body}
          class="compose-body"
          name="body"
          aria-label={t('field.message')}
          value={s.draft.body}
          onInput={(e) => c.update({ body: e.currentTarget.value })}
          onBlur={rememberBody}
          onKeyDown={rememberBody}
        />
      )}
      {s.draft.attachments.length || s.uploads ? (
        <ul class="attachments">
          {s.draft.attachments.map((a) => (
            <li key={a.blobId} class="attachment">
              <Icon name="attach" /> <span class="att-name">{a.name}</span>{' '}
              <span class="muted">{formatSize(a.size)}</span>
              <button
                type="button"
                class="icon-btn"
                aria-label={t('attachment.remove', { name: a.name })}
                onClick={() => c.removeAttachment(a.blobId)}
              >
                <Icon name="close" />
              </button>
            </li>
          ))}
          {s.uploads ? <li class="muted">{t('attachment.uploading', { count: s.uploads })}</li> : null}
        </ul>
      ) : null}
      {s.error ? (
        <p class="error" role="alert">
          {s.error}
        </p>
      ) : null}
      <footer class="compose-foot">
        <span class="split-btn">
          <button type="button" class="primary" onClick={onSend} title={t('send.title')}>
            {t('send')}
          </button>
          <SendLater c={c} />
        </span>
        <button type="button" onClick={() => files.current?.click()}>
          <Icon name="attach" /> {t('attach')}
        </button>
        <input ref={files} type="file" multiple hidden onChange={(e) => addFiles(e.currentTarget.files)} />
        <button
          type="button"
          class="link"
          onClick={() => {
            const next = !rich
            setComposeMode(next ? 'rich' : 'plain')
            c.setRich(next)
          }}
        >
          {rich ? t('mode.plain') : t('mode.rich')}
        </button>
        <span class="grow" />
        <button type="button" class="link danger" onClick={() => c.discard()}>
          {t('discard')}
        </button>
      </footer>
    </>
  )

  return (
    <section
      ref={root}
      class={`compose${dock === undefined ? '' : ' docked'}${dragging ? ' dragging' : ''}`}
      data-window={id}
      data-state={minimized ? 'minimized' : undefined}
      role={dock === undefined ? undefined : 'dialog'}
      aria-modal={dock === undefined ? undefined : 'false'}
      aria-label={dock === undefined ? t('pane.label') : undefined}
      aria-labelledby={dock === undefined ? undefined : `compose-title-${id}`}
      onFocusIn={onFollow}
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes('Files')) {
          e.preventDefault()
          setDragging(true)
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        if (!e.dataTransfer?.files.length) return
        e.preventDefault()
        setDragging(false)
        addFiles(e.dataTransfer.files)
      }}
    >
      <header class="compose-head">
        <h2 id={`compose-title-${id}`}>
          {minimized ? (
            // the button beside it is the keyboard way to restore; this one makes the whole title bar clickable
            <button type="button" class="compose-title" tabIndex={-1} onClick={dock.onRestore}>
              {title}
            </button>
          ) : (
            title
          )}
        </h2>
        <span class="save-state" aria-live="polite">
          {s.saving ? t('save.saving') : s.savedId !== null && !s.dirty ? t('save.saved') : ''}
        </span>
        {dock === undefined ? null : (
          <>
            <button
              type="button"
              class="icon-btn"
              title={minimized ? t('dock.restore') : t('dock.minimize')}
              aria-expanded={!minimized}
              aria-controls={`compose-content-${id}`}
              onClick={minimized ? dock.onRestore : dock.onMinimize}
            >
              <Icon
                name={minimized ? 'chevronUp' : 'minimize'}
                label={minimized ? t('dock.restore') : t('dock.minimize')}
              />
            </button>
            {minimized ? null : (
              <button type="button" class="icon-btn" title={t('dock.expand')} onClick={dock.onExpand}>
                <Icon name="expand" label={t('dock.expand')} />
              </button>
            )}
          </>
        )}
        <button
          type="button"
          class="icon-btn"
          title={t('close.title')}
          disabled={dock !== undefined && s.uploads > 0}
          onClick={onClose}
        >
          <Icon name="close" label={t('close.label')} />
        </button>
      </header>
      {dock === undefined ? (
        content
      ) : (
        <div class="compose-content" id={`compose-content-${id}`} hidden={minimized}>
          {content}
        </div>
      )}
    </section>
  )
}

/** Send later: presets and a custom time, held on the server until then (HOLDUNTIL). */
function SendLater({ c }: { c: ComposeController }): JSX.Element | null {
  const { model } = useApp()
  const t = useT(compose)
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState('')
  if (maxDelayedSend(model) <= 0) return null
  const at = (when: number): void => {
    setOpen(false)
    c.sendLater(when).catch(() => {})
  }
  const now = new Date()
  return (
    <span class="send-later">
      <button
        type="button"
        class="primary split-more"
        aria-label={t('later.label')}
        title={t('later.label')}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="down" />
      </button>
      {open ? (
        <div class="send-later-menu" role="menu">
          <button type="button" role="menuitem" class="link" onClick={() => at(tomorrowMorning(now))}>
            {t('later.tomorrow', { when: sendTime(tomorrowMorning(now)) })}
          </button>
          <button type="button" role="menuitem" class="link" onClick={() => at(mondayMorning(now))}>
            {t('later.monday', { when: sendTime(mondayMorning(now)) })}
          </button>
          <label>
            {t('later.pick')}
            <input
              type="datetime-local"
              aria-label={t('later.at')}
              value={custom}
              onInput={(e) => setCustom(e.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            role="menuitem"
            class="primary"
            disabled={custom === ''}
            onClick={() => at(new Date(custom).getTime())}
          >
            {t('later.schedule')}
          </button>
        </div>
      ) : null}
    </span>
  )
}
