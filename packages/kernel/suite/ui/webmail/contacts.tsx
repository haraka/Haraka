import type { JSX } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import {
  type AddressForm,
  type AddressBook,
  type Card,
  type CardForm,
  cardErrors,
  cardForm,
  displayName,
  emptyCardForm,
  groupByInitial,
  initialsOf,
  photoOf,
  VIP,
} from '../../src/webmail/card.ts'
import { emptyDraft, formatAddress } from '../../src/webmail/compose.ts'
import { contactText } from '../../src/webmail/contacts.i18n.ts'
import { dateFormatter, hue } from '../../src/webmail/format.ts'
import type { Occurrence } from '../../src/webmail/cal/layout.ts'
import { toDate } from '../../src/webmail/cal/time.ts'
import type { Email } from '../../src/webmail/jmap/types.ts'
import type { Command } from '../../src/webmail/keys.ts'
import { formatRoute } from '../../src/webmail/routes.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { useApp, useStore, useSwipeBack } from './hooks.ts'
import { newEventFor } from './calendar.tsx'
import { askConfirm, askText } from './dialogs.tsx'
import { useLocale, useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { onLongPress } from './long-press.ts'
import { contextMenu, copyText, linkTo, openInNewTab } from './menu.tsx'
import { openShare, ShareButton } from './sharing.tsx'

const KIND = { '': 'kind.other', work: 'kind.work', private: 'kind.home', mobile: 'kind.mobile' } as const
const EMAIL_FIELD = { '': 'field.email.other', work: 'field.email.work', private: 'field.email.home' } as const
const PHONE_FIELD = {
  '': 'field.phone.other',
  work: 'field.phone.work',
  private: 'field.phone.home',
  mobile: 'field.phone.mobile',
} as const
const LIST_TEXT = {
  emails: { legend: 'editor.email', item: 'editor.email.item', type: 'editor.email.type', add: 'editor.email.add' },
  phones: { legend: 'editor.phone', item: 'editor.phone.item', type: 'editor.phone.type', add: 'editor.phone.add' },
} as const

const keyFor = <K extends string>(table: Readonly<Record<string, K>>, label: string, fallback: K): K =>
  Object.hasOwn(table, label) ? (table[label] as K) : fallback
const EMPTY_ADDRESS: AddressForm = { street: '', locality: '', region: '', postcode: '', country: '' }

/** A card's photo (a `data:` URI, or the blob fetched through the client), else its initials. */
export function Avatar({ card, size = 36 }: { card: Card; size?: number }): JSX.Element {
  const { model } = useApp()
  const photo = photoOf(card)
  const [src, setSrc] = useState<string | null>(photo?.uri ?? null)
  useEffect(() => {
    if (photo?.uri) return setSrc(photo.uri)
    if (!photo?.blobId) return setSrc(null)
    let url: string | null = null
    let alive = true
    model.client.download(photo.blobId, 'photo', photo.type).then(
      (b) => {
        if (!alive) return
        url = URL.createObjectURL(b)
        setSrc(url)
      },
      () => alive && setSrc(null),
    )
    return () => {
      alive = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [photo?.uri, photo?.blobId, photo?.type, model])
  const email = Object.values(card.emails ?? {})[0]?.address ?? displayName(card)
  return src ? (
    <img class="avatar photo" src={src} alt="" width={size} height={size} />
  ) : (
    <span
      class="avatar"
      style={{ '--h': hue(email), width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size / 2.6)}px` }}
      aria-hidden="true"
    >
      {initialsOf(card)}
    </span>
  )
}

export function ContactsScreen({ card }: { card: string | null }): JSX.Element {
  const ctx = useApp()
  const { contacts, model, navigate, screenKeys, compose, calendar } = ctx
  const t = useT(contactText)
  const locale = useLocale()
  const status = useStore(contacts.store, (s) => s.status)
  const cards = useStore(contacts.store, (s) => s.cards)
  const search = useStore(contacts.store, (s) => s.search)
  const [editing, setEditing] = useState<'new' | 'edit' | null>(null)
  const mayCreate = useStore(contacts.store, (s) => s.books.some((b) => b.myRights?.mayWrite !== false))

  useEffect(() => {
    contacts.start().catch((err) => model.notify(errorText(err), true))
  }, [contacts, model])
  // "Edit" in a row's menu opens that card in the editor
  const editNext = useRef<string | null>(null)
  useEffect(() => {
    setEditing(editNext.current !== null && editNext.current === card ? 'edit' : null)
    editNext.current = null
  }, [card])
  const books = useStore(contacts.store, (s) => s.books)
  const mayWriteCard = (c: Card): boolean =>
    Object.keys(c.addressBookIds ?? {}).every((b) => books.find((x) => x.id === b)?.myRights?.mayWrite !== false)
  useLayoutEffect(() => {
    screenKeys.current = (command: Command): boolean => {
      if (editing !== null) return false
      if (command === 'newContact' && mayCreate) setEditing('new')
      else if (command === 'back' && card !== null) navigate(formatRoute({ kind: 'contacts', card: null }))
      else return false
      return true
    }
    return () => {
      screenKeys.current = null
    }
  }, [screenKeys, editing, mayCreate, card, navigate])

  // iOS sends no contextmenu for a long press: the press opens the row's menu
  const listRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const el = listRef.current
    if (el === null) return
    return onLongPress(el, (at) => {
      const row = at.closest('.card-row')
      if (row === null) return
      const box = row.getBoundingClientRect()
      const pos = { clientX: box.left + Math.min(24, box.width / 2), clientY: box.top + box.height / 2 }
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ...pos }))
    })
  }, [])
  const open = (id: string | null): void => navigate(formatRoute({ kind: 'contacts', card: id }))
  useSwipeBack(card === null ? null : () => open(null))
  const cardMenu = (c: Card) =>
    contextMenu(displayName(c), () => {
      const hash = formatRoute({ kind: 'contacts', card: c.id })
      const email = Object.values(c.emails ?? {})[0]?.address
      const full = email ? formatAddress({ name: displayName(c), email }) : ''
      return [
        { label: t('menu.open'), icon: 'contacts', run: () => open(c.id) },
        { label: t('menu.openNewTab'), run: () => openInNewTab(hash) },
        {
          label: t('menu.copyLink'),
          run: () => copyText(linkTo(hash), model.notify.bind(model), 'Link'),
        },
        '-',
        !!email && {
          label: t('menu.writeTo'),
          icon: 'compose',
          run: () => compose({ ...emptyDraft(ctx.own.state.identities[0]), to: `${full}, ` }),
        },
        !!email &&
          calendar.available && {
            label: t('menu.invite'),
            icon: 'calendar',
            run: () => newEventFor(ctx, { participants: full }),
          },
        !!email && {
          label: t('menu.copyAddress'),
          run: () => copyText(email, model.notify.bind(model), 'Address'),
        },
        mayWriteCard(c) && '-',
        mayWriteCard(c) && {
          label: c.keywords?.[VIP] ? t('vip.remove') : t('vip.add'),
          icon: 'star',
          run: () => contacts.setVip(c.id, !c.keywords?.[VIP]).catch((err) => model.notify(errorText(err), true)),
        },
        mayWriteCard(c) && {
          label: t('menu.edit'),
          icon: 'drafts',
          run: () => {
            if (c.id === card) setEditing('edit')
            else {
              editNext.current = c.id
              open(c.id)
            }
          },
        },
        mayWriteCard(c) && {
          label: t('menu.delete'),
          icon: 'trash',
          danger: true,
          run: async () => {
            const sure = await askConfirm({
              title: t('delete.title', { name: displayName(c) }),
              confirm: t('action.delete'),
              danger: true,
            })
            if (!sure) return
            contacts.remove(c.id).then(
              () => c.id === card && open(null),
              (err) => model.notify(errorText(err), true),
            )
          },
        },
      ]
    })

  return (
    <>
      <div class="list-col contacts-list" data-status={status}>
        <div class="toolbar contacts-toolbar">
          <span class="pane-title">{search ? t('list.titleMatching', { search }) : t('list.title')}</span>
          {mayCreate ? (
            <button
              type="button"
              class="primary push-right"
              title={t('list.newTitle', { key: 'c' })}
              onClick={() => setEditing('new')}
            >
              <Icon name="plus" /> {t('list.new')}
            </button>
          ) : null}
        </div>
        <section class="card-list" aria-label={t('list.title')} ref={listRef}>
          {groupByInitial(cards, locale).map(([letter, group]) => (
            <section key={letter} class="letter-group" aria-label={letter}>
              <h3 class="letter">{letter}</h3>
              <ul>
                {group.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      class={`card-row${c.id === card ? ' selected' : ''}`}
                      aria-current={c.id === card ? 'true' : undefined}
                      onClick={() => open(c.id)}
                      onContextMenu={cardMenu(c)}
                    >
                      <Avatar card={c} />
                      <span class="card-row-text">
                        <strong>
                          {displayName(c)}
                          {c.keywords?.[VIP] ? (
                            <span class="vip" title="VIP">
                              <Icon name="star" label="VIP" />
                            </span>
                          ) : null}
                        </strong>
                        <span class="muted card-row-sub">{Object.values(c.emails ?? {})[0]?.address ?? ''}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </section>
        {status === 'ready' && cards.length === 0 ? (
          <div class="empty">
            <Icon name={search ? 'search' : 'contacts'} />
            <p class="empty-title">{search ? t('list.noMatch') : t('list.none')}</p>
            <p class="empty-hints">
              <span>
                <kbd>c</kbd> {t('list.new')}
              </span>
              <span class="empty-dot" aria-hidden="true">
                ·
              </span>
              <span>
                <kbd>/</kbd> {t('list.hint.search')}
              </span>
            </p>
          </div>
        ) : null}
      </div>
      <div class="reader-col contact-pane">
        {editing === 'new' ? (
          <CardEditor
            initial={emptyCardForm(
              contacts.state.books.find((b) => b.id === contacts.state.bookId && b.myRights?.mayWrite !== false)?.id ??
                contacts.defaultBook()?.id ??
                '',
            )}
            onCancel={() => setEditing(null)}
            onSave={async (f) => {
              const id = await contacts.create(f)
              setEditing(null)
              open(id)
            }}
          />
        ) : card !== null ? (
          <CardPane
            key={card}
            id={card}
            editing={editing === 'edit'}
            onEdit={(on) => setEditing(on ? 'edit' : null)}
            onDeleted={() => open(null)}
            onBack={() => open(null)}
          />
        ) : (
          <div class="empty empty-reader">
            <Icon name="contacts" />
            <p class="empty-title">{t('list.choose', { key: 'c' })}</p>
            <p class="empty-hints">
              <span>
                <kbd>c</kbd> {t('list.new')}
              </span>
              <span class="empty-dot" aria-hidden="true">
                ·
              </span>
              <span>
                <kbd>/</kbd> {t('list.hint.search')}
              </span>
              <span class="empty-dot" aria-hidden="true">
                ·
              </span>
              <span>
                <kbd>?</kbd> {t('list.hint.shortcuts')}
              </span>
            </p>
          </div>
        )}
      </div>
    </>
  )
}

function CardPane({
  id,
  editing,
  onEdit,
  onDeleted,
  onBack,
}: {
  id: string
  editing: boolean
  onEdit: (on: boolean) => void
  onDeleted: () => void
  onBack: () => void
}): JSX.Element {
  const ctx = useApp()
  const { contacts, model, compose, calendar, account } = ctx
  const t = useT(contactText)
  const identities = useStore(model.store, (s) => s.identities)
  const listed = useStore(contacts.store, (s) => s.cards.find((c) => c.id === id))
  const [card, setCard] = useState<Card | null>(null)
  const [missing, setMissing] = useState(false)
  // reload when the list says the card changed (an edit here, or a push)
  useEffect(() => {
    contacts.card(id).then(setCard, () => setMissing(true))
  }, [contacts, id, listed])
  const books = useStore(contacts.store, (s) => s.books)
  if (missing) return <p class="muted empty">{t('card.missing')}</p>
  if (card === null) return <p class="muted empty">{t('card.loading')}</p>
  // a shared address book: only what the owner allows (RFC 9610 §2 mayWrite)
  const writable = Object.keys(card.addressBookIds ?? {}).every(
    (b) => books.find((x) => x.id === b)?.myRights?.mayWrite !== false,
  )
  if (editing)
    return (
      <CardEditor
        initial={cardForm(card)}
        hasPhoto={photoOf(card) !== null}
        onCancel={() => onEdit(false)}
        onSave={async (f) => {
          await contacts.save(id, f)
          setCard(await contacts.card(id))
          onEdit(false)
        }}
      />
    )
  const f = cardForm(card)
  const name = displayName(card)
  const addresses = f.emails.map((e) => e.value).filter(Boolean)
  const first = addresses[0]
  const vip = card.keywords?.[VIP] === true
  const write = (email: string): void =>
    compose({ ...emptyDraft(identities[0]), to: `${formatAddress({ name, email })}, ` })
  return (
    <article class="contact-card" aria-label={name}>
      <button type="button" class="tool contact-back" onClick={onBack}>
        <Icon name="back" />
        <span class="tool-label">{t('card.back')}</span>
      </button>
      <header class="contact-head">
        <Avatar card={card} size={88} />
        <div>
          <h2>
            {name}
            {writable ? (
              <button
                type="button"
                class={`icon-btn vip-toggle${vip ? ' on' : ''}`}
                aria-pressed={vip}
                title={vip ? t('vip.remove') : t('vip.add')}
                onClick={() => {
                  contacts
                    .setVip(id, !vip)
                    .then(async () => setCard(await contacts.card(id)))
                    .catch((err) => model.notify(errorText(err), true))
                }}
              >
                <Icon name="star" label="VIP" />
              </button>
            ) : null}
          </h2>
          {f.organization ? <div class="muted">{f.organization}</div> : null}
        </div>
      </header>
      <div class="contact-actions">
        {first ? (
          <button type="button" class="primary" onClick={() => write(first)}>
            <Icon name="compose" /> {t('action.write')}
          </button>
        ) : null}
        {first && calendar.available ? (
          <button
            type="button"
            onClick={() => newEventFor(ctx, { participants: formatAddress({ name, email: first }) })}
          >
            <Icon name="calendar" /> {t('action.invite')}
          </button>
        ) : null}
        {f.phones[0] ? (
          <a class="button" href={`tel:${f.phones[0].value.replace(/[^\d+]/g, '')}`}>
            {t('action.call')}
          </a>
        ) : null}
        {writable ? (
          <>
            <button type="button" onClick={() => onEdit(true)}>
              {t('action.edit')}
            </button>
            <button
              type="button"
              class="danger"
              onClick={async () => {
                const sure = await askConfirm({
                  title: t('delete.title', { name }),
                  confirm: t('action.delete'),
                  danger: true,
                })
                if (!sure) return
                contacts.remove(id).then(onDeleted, (err) => model.notify(errorText(err), true))
              }}
            >
              {t('action.delete')}
            </button>
          </>
        ) : null}
      </div>
      <dl class="contact-fields">
        {f.emails.map((e) => (
          <div key={`e${e.value}`}>
            <dt>{t(keyFor(EMAIL_FIELD, e.label, 'field.email.other'))}</dt>
            <dd>
              <button
                type="button"
                class="link"
                title={t('action.writeTo', { address: e.value })}
                onClick={() =>
                  compose({ ...emptyDraft(identities[0]), to: `${formatAddress({ name, email: e.value })}, ` })
                }
              >
                {e.value}
              </button>
            </dd>
          </div>
        ))}
        {f.phones.map((p) => (
          <div key={`p${p.value}`}>
            <dt>{t(keyFor(PHONE_FIELD, p.label, 'field.phone.other'))}</dt>
            <dd>
              <a href={`tel:${p.value.replace(/[^\d+]/g, '')}`}>{p.value}</a>
            </dd>
          </div>
        ))}
        {f.addresses.map((a, i) => (
          <div key={`a${i}`}>
            <dt>{t('field.address')}</dt>
            <dd class="address">
              {[a.street, [a.postcode, a.locality].filter(Boolean).join(' '), a.region, a.country]
                .filter(Boolean)
                .join('\n')}
            </dd>
          </div>
        ))}
        {f.note ? (
          <div>
            <dt>{t('field.notes')}</dt>
            <dd class="note">{f.note}</dd>
          </div>
        ) : null}
      </dl>
      {account === null && addresses.length ? <WithThem name={name} addresses={addresses} /> : null}
    </article>
  )
}

function CardEditor({
  initial,
  hasPhoto = false,
  onSave,
  onCancel,
}: {
  initial: CardForm
  hasPhoto?: boolean
  onSave: (f: CardForm) => Promise<void>
  onCancel: () => void
}): JSX.Element {
  const { contacts } = useApp()
  const t = useT(contactText)
  // read-only books (a shared one, the company directory) take no cards
  const books = useStore(contacts.store, (s) => s.books).filter((b) => b.myRights?.mayWrite !== false)
  const [f, setF] = useState(initial)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const first = useRef<HTMLInputElement>(null)
  useEffect(() => first.current?.focus(), [])
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview)
    },
    [preview],
  )
  const set = (p: Partial<CardForm>): void => setF((x) => ({ ...x, ...p }))
  type ListKey = 'emails' | 'phones'
  const setItem = (key: ListKey, i: number, p: Partial<CardForm[ListKey][number]>): void =>
    setF((x) => ({ ...x, [key]: x[key].map((v, j) => (j === i ? { ...v, ...p } : v)) }))
  const setAddress = (i: number, p: Partial<AddressForm>): void =>
    setF((x) => ({ ...x, addresses: x.addresses.map((v, j) => (j === i ? { ...v, ...p } : v)) }))

  const save = async (): Promise<void> => {
    if (uploading) return
    const errors = cardErrors(f)
    if (errors.length) return setError(errors.join('. '))
    setBusy(true)
    setError('')
    try {
      await onSave(f)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }
  const upload = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return
    // a card saved before the upload ends would lose the photo
    setUploading(true)
    try {
      const photo = await contacts.uploadPhoto(file)
      set({ photo })
      setPreview(URL.createObjectURL(file))
    } catch (err) {
      setError(errorText(err))
    } finally {
      setUploading(false)
    }
  }

  return (
    <form
      class="card-editor event-form"
      aria-label={t('editor.label')}
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
    >
      <div class="row2">
        <label>
          {t('editor.given')}
          <input ref={first} value={f.given} onInput={(e) => set({ given: e.currentTarget.value })} />
        </label>
        <label>
          {t('editor.surname')}
          <input value={f.surname} onInput={(e) => set({ surname: e.currentTarget.value })} />
        </label>
      </div>
      <label>
        {t('editor.organization')}
        <input value={f.organization} onInput={(e) => set({ organization: e.currentTarget.value })} />
      </label>
      {books.length > 1 ? (
        <label>
          {t('editor.book')}
          <select value={f.bookId} onChange={(e) => set({ bookId: e.currentTarget.value })}>
            {books.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <fieldset>
        <legend>{t('editor.photo')}</legend>
        <div class="photo-row">
          {preview ? <img class="avatar photo" src={preview} alt="" width={48} height={48} /> : null}
          <label class="file-pick">
            <span class="link">
              {(f.photo === undefined ? hasPhoto : f.photo !== null) ? t('editor.photo.change') : t('editor.photo.add')}
            </span>
            <input
              type="file"
              accept="image/*"
              aria-label={t('editor.photo')}
              onChange={(e) => upload(e.currentTarget.files?.[0])}
            />
          </label>
          <button
            type="button"
            class="link"
            onClick={() => {
              set({ photo: null })
              setPreview(null)
            }}
          >
            {t('editor.photo.remove')}
          </button>
        </div>
      </fieldset>
      {(['emails', 'phones'] as const).map((key) => (
        <fieldset key={key}>
          <legend>{t(LIST_TEXT[key].legend)}</legend>
          {f[key].map((item, i) => (
            <div key={i} class="alert-row">
              <input
                type="text"
                inputMode={key === 'emails' ? 'email' : 'tel'}
                aria-label={t(LIST_TEXT[key].item, { n: String(i + 1) })}
                value={item.value}
                onInput={(e) => setItem(key, i, { value: e.currentTarget.value })}
              />
              <select
                aria-label={t(LIST_TEXT[key].type, { n: String(i + 1) })}
                value={item.label}
                onChange={(e) => setItem(key, i, { label: e.currentTarget.value })}
              >
                {(key === 'emails' ? ['', 'work', 'private'] : ['', 'mobile', 'work', 'private']).map((l) => (
                  <option key={l} value={l}>
                    {t(keyFor(KIND, l, 'kind.other'))}
                  </option>
                ))}
              </select>
              <button type="button" class="link" onClick={() => set({ [key]: f[key].filter((_, j) => j !== i) })}>
                {t('editor.remove')}
              </button>
            </div>
          ))}
          <button type="button" class="link" onClick={() => set({ [key]: [...f[key], { value: '', label: '' }] })}>
            {t(LIST_TEXT[key].add)}
          </button>
        </fieldset>
      ))}
      <fieldset>
        <legend>{t('field.address')}</legend>
        {f.addresses.map((a, i) => (
          <div key={i} class="address-form">
            <input
              aria-label={t('editor.street.item', { n: String(i + 1) })}
              placeholder={t('editor.street')}
              value={a.street}
              onInput={(e) => setAddress(i, { street: e.currentTarget.value })}
            />
            <div class="row2">
              <input
                aria-label={t('editor.city.item', { n: String(i + 1) })}
                placeholder={t('editor.city')}
                value={a.locality}
                onInput={(e) => setAddress(i, { locality: e.currentTarget.value })}
              />
              <input
                aria-label={t('editor.region.item', { n: String(i + 1) })}
                placeholder={t('editor.region')}
                value={a.region}
                onInput={(e) => setAddress(i, { region: e.currentTarget.value })}
              />
            </div>
            <div class="row2">
              <input
                aria-label={t('editor.postcode.item', { n: String(i + 1) })}
                placeholder={t('editor.postcode')}
                value={a.postcode}
                onInput={(e) => setAddress(i, { postcode: e.currentTarget.value })}
              />
              <input
                aria-label={t('editor.country.item', { n: String(i + 1) })}
                placeholder={t('editor.country')}
                value={a.country}
                onInput={(e) => setAddress(i, { country: e.currentTarget.value })}
              />
            </div>
            <button
              type="button"
              class="link"
              onClick={() => set({ addresses: f.addresses.filter((_, j) => j !== i) })}
            >
              {t('editor.address.remove')}
            </button>
          </div>
        ))}
        <button type="button" class="link" onClick={() => set({ addresses: [...f.addresses, EMPTY_ADDRESS] })}>
          {t('editor.address.add')}
        </button>
      </fieldset>
      <label>
        {t('field.notes')}
        <textarea rows={3} value={f.note} onInput={(e) => set({ note: e.currentTarget.value })} />
      </label>
      {error ? (
        <p class="error" role="alert">
          {error}
        </p>
      ) : null}
      <div class="form-foot">
        <button type="submit" class="primary" disabled={busy || uploading}>
          {t('editor.save')}
        </button>
        <button type="button" onClick={onCancel}>
          {t('editor.cancel')}
        </button>
      </div>
    </form>
  )
}

/** Sidebar on the contacts screen: every contact, or one address book; new, rename and delete books. */
export function AddressBookList(): JSX.Element {
  const { contacts, model } = useApp()
  const t = useT(contactText)
  const books = useStore(contacts.store, (s) => s.books)
  const current = useStore(contacts.store, (s) => s.bookId)
  const vip = useStore(contacts.store, (s) => s.vip)
  const report = (p: Promise<unknown>): void => {
    p.catch((err) => model.notify(errorText(err), true))
  }
  const rename = async (b: AddressBook): Promise<void> => {
    const name = (
      await askText({
        title: t('books.renameTitle', { name: b.name }),
        label: t('books.namePrompt'),
        initial: b.name,
        confirm: t('books.rename.confirm'),
      })
    )?.trim()
    if (name && name !== b.name) report(contacts.renameBook(b.id, name))
  }
  const remove = async (b: AddressBook): Promise<void> => {
    const sure = await askConfirm({
      title: t('books.deleteConfirm', { name: b.name }),
      confirm: t('action.delete'),
      danger: true,
    })
    if (sure) report(contacts.destroyBook(b.id))
  }
  const menu = (b: AddressBook) =>
    contextMenu(b.name, () => [
      { label: t('books.show'), icon: 'folder', run: () => report(contacts.show({ bookId: b.id, vip: false })) },
      b.myRights?.mayDelete !== false && '-',
      b.myRights?.mayDelete !== false && { label: t('books.rename'), icon: 'drafts', run: () => rename(b) },
      b.myRights?.mayShare && {
        label: t('books.share'),
        icon: 'share',
        run: () => openShare({ kind: 'addressbook', accountId: contacts.client.accountId, id: b.id, name: b.name }),
      },
      b.myRights?.mayDelete !== false &&
        !b.isDefault && { label: t('menu.delete'), icon: 'trash', danger: true, run: () => remove(b) },
    ])
  return (
    <div class="calendar-list">
      <h3 class="side-head">{t('books.title')}</h3>
      <ul class="folders">
        <li class={`folder${current === null && !vip ? ' current' : ''}`}>
          <button
            type="button"
            class="folder-link"
            aria-current={current === null && !vip ? 'page' : undefined}
            onClick={() => report(contacts.show({ bookId: null, vip: false }))}
          >
            <Icon name="contacts" /> <span class="name">{t('books.all')}</span>
          </button>
        </li>
        <li class={`folder${vip ? ' current' : ''}`}>
          <button
            type="button"
            class="folder-link"
            aria-current={vip ? 'page' : undefined}
            onClick={() => report(contacts.show({ bookId: null, vip: true }))}
          >
            <Icon name="star" /> <span class="name">{t('books.vip')}</span>
          </button>
        </li>
        {books.map((b) => (
          <li
            key={b.id}
            class={`folder${current === b.id ? ' current' : ''}`}
            data-book={b.name}
            onContextMenu={menu(b)}
          >
            <button
              type="button"
              class="folder-link"
              aria-current={current === b.id ? 'page' : undefined}
              onClick={() => report(contacts.show({ bookId: b.id, vip: false }))}
            >
              <Icon name="folder" /> <span class="name">{b.name}</span>
            </button>
            {b.myRights?.mayShare ? (
              <ShareButton
                target={{ kind: 'addressbook', accountId: contacts.client.accountId, id: b.id, name: b.name }}
              />
            ) : null}
            {b.myRights?.mayDelete === false ? null : (
              <>
                <button
                  type="button"
                  class="icon-btn folder-delete"
                  title={t('books.renameTitle', { name: b.name })}
                  onClick={() => rename(b)}
                >
                  <Icon name="drafts" label={t('books.renameTitle', { name: b.name })} />
                </button>
                {b.isDefault ? null : (
                  <button
                    type="button"
                    class="icon-btn folder-delete"
                    title={t('books.deleteTitle', { name: b.name })}
                    onClick={() => remove(b)}
                  >
                    <Icon name="close" label={t('books.deleteTitle', { name: b.name })} />
                  </button>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      <button
        type="button"
        class="link new-folder"
        onClick={async () => {
          const name = (
            await askText({ title: t('books.new'), label: t('books.newPrompt'), confirm: t('books.create.confirm') })
          )?.trim()
          if (name) report(contacts.createBook(name))
        }}
      >
        <Icon name="plus" /> {t('books.new')}
      </button>
    </div>
  )
}

const SHORT_DATE: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }
const OCCURRENCE_TIME: Intl.DateTimeFormatOptions = {
  timeZone: 'UTC',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
}

/** On a contact's card: the latest mail with them and their next events, each a link. */
function WithThem({ name, addresses }: { name: string; addresses: readonly string[] }): JSX.Element {
  const { own, calendar, navigate } = useApp()
  const t = useT(contactText)
  const [mail, setMail] = useState<readonly Email[] | null>(null)
  const [events, setEvents] = useState<readonly Occurrence[] | null>(null)
  const key = addresses.join()
  useEffect(() => {
    let alive = true
    own.recentWith(addresses).then(
      (list) => alive && setMail(list),
      () => alive && setMail([]),
    )
    if (calendar.available)
      calendar.upcomingWith(addresses).then(
        (list) => alive && setEvents(list),
        () => alive && setEvents([]),
      )
    return () => {
      alive = false
    }
  }, [key, own, calendar])
  const search = addresses.map((a) => `from:${a} OR to:${a}`).join(' OR ')
  return (
    <>
      <section class="with-them" aria-label={t('with.mail', { name })}>
        <h3>
          {t('with.recent')}
          <button
            type="button"
            class="link small"
            onClick={() => navigate(formatRoute({ kind: 'mail', mailboxId: null, search, thread: null }))}
          >
            {t('with.findAll')}
          </button>
        </h3>
        {mail === null ? <p class="muted small">{t('card.loading')}</p> : null}
        {mail?.length === 0 ? <p class="muted small">{t('with.noMail')}</p> : null}
        <ul>
          {(mail ?? []).map((e) => (
            <li key={e.id}>
              <button
                type="button"
                class="with-row"
                onClick={() => navigate(formatRoute({ kind: 'mail', mailboxId: null, search, thread: e.id }))}
              >
                <span class="with-subject">{e.subject || t('card.noSubject')}</span>
                <span class="muted small">{dateFormatter(SHORT_DATE).format(new Date(e.receivedAt))}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
      {calendar.available ? (
        <section class="with-them" aria-label={t('with.events', { name })}>
          <h3>{t('with.upcoming')}</h3>
          {events === null ? <p class="muted small">{t('card.loading')}</p> : null}
          {events?.length === 0 ? <p class="muted small">{t('with.nothing')}</p> : null}
          <ul>
            {(events ?? []).map((o) => (
              <li key={o.id}>
                <button
                  type="button"
                  class="with-row"
                  onClick={() => navigate(formatRoute({ kind: 'calendar', view: 'day', date: toDate(o.start) }))}
                >
                  <span class="with-subject">{o.event.title || t('card.noTitle')}</span>
                  <span class="muted small">{dateFormatter(OCCURRENCE_TIME).format(o.start)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  )
}
