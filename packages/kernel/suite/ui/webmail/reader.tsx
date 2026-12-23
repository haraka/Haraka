import { Fragment, type JSX } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { emptyDraft, parseAddresses, unsubscribeOf } from '../../src/webmail/compose.ts'
import {
  displayName,
  formatSize,
  fullDate,
  hue,
  initials,
  linkify,
  listDate,
  quoteBlocks,
  relativeAge,
  safeDecode,
} from '../../src/webmail/format.ts'
import type { Email, EmailAddress, EmailBodyPart } from '../../src/webmail/jmap/types.ts'
import { inlineParts, previewKind } from '../../src/webmail/preview.ts'
import { loadsRemoteImages, needsKnown, proxySource, senderOf } from '../../src/webmail/remote-images.ts'
import { trustedAuthservIds } from '../../src/webmail/cal/invite.ts'
import { FRAME_SANDBOX } from '../../src/webmail/sanitise.ts'
import { errorText, type MailModel } from '../../src/webmail/state/mail.ts'
import { maskedLabel } from '../../src/webmail/state/masked.ts'
import { formatRoute } from '../../src/webmail/routes.ts'
import { saveBlob, useApp, useStore, useSwipeBack } from './hooks.ts'
import { Icon } from './icons.tsx'
import { InviteCards } from './invite.tsx'
import { addressMenu, emlName, moveItems, responseDraft } from './mail-menus.tsx'
import { isSmimePart } from '../../src/webmail/state/smime.ts'
import { DecryptedBody, SmimeBanner, useSmime } from './smime.tsx'
import { dropdown } from './shell.tsx'
import { contextMenu, type MenuEntry, openInNewTab } from './menu.tsx'
import { useSource } from './source.tsx'

export function Toolbar({ onMove }: { onMove: () => void }): JSX.Element {
  const { model } = useApp()
  const count = useStore(model.store, (s) => s.selected.size)
  const folder = useStore(model.store, (s) =>
    s.view.search === '' ? s.mailboxes.find((m) => m.id === s.view.mailboxId) : undefined,
  )
  const markAll =
    folder !== undefined && folder.myRights?.maySetSeen !== false && folder.unreadEmails > 0
      ? () => {
          model.markAllRead(folder.id).catch(() => {})
        }
      : null
  return (
    <div class="toolbar list-tools" role="toolbar" aria-label="Actions">
      {count > 0 ? <span class="sel-count">{count} selected</span> : null}
      <ActionButtons
        onMove={onMove}
        more={markAll ? [{ label: 'Mark all as read', icon: 'readAll', hint: 'Shift+C', run: markAll }] : []}
      />
      {markAll ? <ToolButton extra icon="readAll" label="Mark all as read" keys="Shift+C" onClick={markAll} /> : null}
      {count > 0 ? (
        <button type="button" class="link" onClick={() => model.clearSelection()}>
          Clear
        </button>
      ) : null}
    </div>
  )
}

/**
 * Archive, Delete, Spam, Move to, Flag, Mark read: on the selection, else the cursor or open conversation. With
 * `more`, a "More actions" menu holds Spam, Flag and `more` for a phone's one-row toolbar.
 */
function ActionButtons({ onMove, more }: { onMove: () => void; more?: readonly MenuEntry[] }): JSX.Element {
  const ctx = useApp()
  const { model } = ctx
  const role = useStore(model.store, (s) =>
    s.view.search === '' ? (s.mailboxes.find((m) => m.id === s.view.mailboxId)?.role ?? null) : null,
  )
  useStore(model.store, (s) => s.selected)
  useStore(model.store, (s) => s.cursor)
  useStore(model.store, (s) => s.version)
  // a shared folder: only what the owner allows (RFC 8621 §2 myRights)
  const rights = useStore(model.store, () => model.rights)
  const act = (fn: () => Promise<void>) => () => {
    fn().catch(() => {})
  }
  const anyUnread = model.targets().some((id) => model.row(model.indexOf(id))?.unread)
  const spam = rights.mayRemoveItems && role !== 'junk'
  const markSpam = act(() => model.markSpam())
  const flag = act(() => model.toggleFlag())
  return (
    <>
      {rights.mayRemoveItems ? (
        <>
          {role !== 'archive' ? (
            <ToolButton icon="archive" label="Archive" keys="e" onClick={act(() => model.archive())} />
          ) : null}
          <ToolButton icon="trash" label="Delete" keys="#" onClick={act(() => model.remove())} />
          {spam ? <ToolButton extra icon="spam" label="Spam" keys="!" onClick={markSpam} /> : null}
          <button
            type="button"
            class="tool"
            title="Move to (m)"
            aria-haspopup="menu"
            onClick={(e) => {
              if (model.targets().length === 0) return
              dropdown(e, 'Move to', [
                ...moveItems(ctx, model.targets()),
                '-',
                { label: 'Choose a folder…', hint: 'm', run: onMove },
              ])
            }}
          >
            <Icon name="move" />
            <span class="tool-label">Move to</span>
            <span class="tool-caret">
              <Icon name="down" />
            </span>
          </button>
        </>
      ) : null}
      {rights.maySetKeywords ? <ToolButton extra icon="flag" label="Flag" keys="s" onClick={flag} /> : null}
      {rights.maySetSeen ? (
        <ToolButton
          icon="unread"
          label={anyUnread ? 'Mark read' : 'Mark unread'}
          keys={anyUnread ? 'Shift+I' : 'Shift+U'}
          onClick={act(() => model.toggleRead())}
        />
      ) : null}
      {more !== undefined && (spam || rights.maySetKeywords || more.length > 0) ? (
        <button
          type="button"
          class="tool tool-more"
          title="More actions"
          aria-label="More actions"
          aria-haspopup="menu"
          onClick={(e) =>
            dropdown(e, 'More actions', [
              spam && { label: 'Spam', icon: 'spam', hint: '!', run: markSpam },
              rights.maySetKeywords && { label: 'Flag', icon: 'flag', hint: 's', run: flag },
              ...more,
            ])
          }
        >
          <Icon name="more" />
        </button>
      ) : null}
    </>
  )
}

/** A toolbar button with its icon and its name; the name hides in a narrow pane. */
function ToolButton({
  icon,
  label,
  keys,
  onClick,
  extra = false,
}: {
  icon: string
  label: string
  keys: string | undefined
  onClick: () => void
  /** Moves to the "More actions" menu on a phone. */
  extra?: boolean
}): JSX.Element {
  return (
    <button
      type="button"
      class={extra ? 'tool tool-extra' : 'tool'}
      title={keys === undefined ? label : `${label} (${keys})`}
      aria-keyshortcuts={keys}
      onClick={onClick}
    >
      <Icon name={icon} />
      <span class="tool-label">{label}</span>
    </button>
  )
}

/** Scrolls the card to just below the sticky toolbar, whichever ancestor scrolls; the first card, to the top. */
function scrollToMessage(root: HTMLElement, id: string): void {
  const card = root.querySelector<HTMLElement>(`[data-email="${CSS.escape(id)}"]`)
  const bar = root.querySelector<HTMLElement>('.reader-bar')
  if (card === null || bar === null) return
  if (root.querySelector('[data-email]') === card) {
    root.scrollIntoView({ block: 'start', behavior: 'instant' })
    return
  }
  card.style.scrollMarginTop = `${bar.offsetHeight + Number.parseFloat(getComputedStyle(card).marginTop)}px`
  card.scrollIntoView({ block: 'start', behavior: 'instant' })
}

/**
 * The open conversation: Back, the actions and "n of N" above; the subject; one card per message, the unread ones
 * and the last open; Reply, Reply all and Forward below.
 */
export function Reader({ onBack, onMove }: { onBack: () => void; onMove: () => void }): JSX.Element | null {
  const ctx = useApp()
  const { model, compose, pane } = ctx
  const open = useStore(model.store, (s) => s.open)
  useStore(model.store, (s) => s.version)
  const total = useStore(model.store, (s) => s.list.total)
  const index = useStore(model.store, (s) => (s.cursor === null ? -1 : s.list.ids.indexOf(s.cursor)))
  const view = useStore(model.store, (s) => s.view)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const threadId = open?.threadId
  const loaded = open !== null && !open.loading
  const article = useRef<HTMLElement>(null)
  const scrollTo = useRef<string | null>(null)
  // Unread messages open expanded, and the first of them is where to scroll; before paint, so the top never shows.
  useLayoutEffect(() => {
    if (!loaded || open === null) return
    scrollTo.current = open.unread[0] ?? open.emailIds.at(-1) ?? null
    setExpanded(new Set(open.unread))
  }, [threadId, loaded])
  // Once per opened thread, after its expanded cards have their final height.
  useLayoutEffect(() => {
    const id = scrollTo.current
    const root = article.current
    if (id === null || root === null) return
    scrollTo.current = null
    scrollToMessage(root, id)
  }, [expanded])
  // in place of the list, the conversation takes the focus the list (or the search box) had
  useEffect(() => {
    if (!pane && threadId !== undefined) article.current?.focus({ preventScroll: true })
  }, [threadId, pane])
  useSwipeBack(open === null ? null : onBack)
  if (open === null)
    return pane ? (
      <div class="reader empty-reader empty">
        <Icon name="mail" />
        <p class="empty-title">Select a conversation to read it</p>
        <p class="empty-hints">
          <span>
            <kbd>c</kbd> Compose
          </span>
          <span class="empty-dot" aria-hidden="true">
            ·
          </span>
          <span>
            <kbd>/</kbd> Search
          </span>
          <span class="empty-dot" aria-hidden="true">
            ·
          </span>
          <span>
            <kbd>?</kbd> Shortcuts
          </span>
        </p>
      </div>
    ) : null
  const emails = open.emailIds.flatMap((id) => model.emails.get(id) ?? [])
  const waiting = open.loading && emails.some((e) => e.bodyValues === undefined)
  const subject = emails[0]?.subject || '(no subject)'
  const last = emails.at(-1)
  const step = (delta: number) => () => {
    model.moveCursor(delta).catch(() => {})
  }
  const link = formatRoute({
    kind: 'mail',
    mailboxId: view.mailboxId,
    search: view.search,
    thread: model.state.cursor,
    account: ctx.account ?? undefined,
  })
  return (
    <article class="reader" aria-label="Conversation" ref={article} tabIndex={-1}>
      <div class="toolbar reader-bar" role="toolbar" aria-label="Conversation actions">
        <button type="button" class="tool back-btn" title="Back to the list (Esc)" onClick={onBack}>
          <Icon name="back" />
          <span class="tool-label">Back</span>
        </button>
        {pane ? null : <ActionButtons onMove={onMove} />}
        {index >= 0 ? (
          <span class="thread-nav">
            <button
              type="button"
              class="icon-btn nav-up"
              title="Previous conversation (k)"
              disabled={index === 0}
              onClick={step(-1)}
            >
              <Icon name="back" label="Previous conversation" />
            </button>
            <span>
              {(index + 1).toLocaleString()} of {total.toLocaleString()}
            </span>
            <button
              type="button"
              class="icon-btn nav-down"
              title="Next conversation (j)"
              disabled={index >= total - 1}
              onClick={step(1)}
            >
              <Icon name="back" label="Next conversation" />
            </button>
          </span>
        ) : null}
      </div>
      <header class="reader-head">
        <h1 class="thread-subject">{subject}</h1>
        <button type="button" class="icon-btn" title="Open in a new tab" onClick={() => openInNewTab(link)}>
          <Icon name="external" label="Open in a new tab" />
        </button>
      </header>
      {waiting ? <div class="loading">Loading…</div> : null}
      {(waiting && emails.length > 1 ? [] : emails).map((e) => {
        const isOpen = e === last || expanded.has(e.id) || e.bodyValues === undefined
        return (
          <MessageView
            key={e.id}
            email={e}
            expanded={isOpen}
            onToggle={() =>
              setExpanded((s) => {
                const n = new Set(s)
                if (n.has(e.id)) n.delete(e.id)
                else n.add(e.id)
                return n
              })
            }
          />
        )
      })}
      {last !== undefined ? (
        <div class="reply-bar">
          <button type="button" onClick={() => compose(responseDraft(ctx, last, 'reply'))}>
            <Icon name="reply" /> Reply
          </button>
          <button type="button" onClick={() => compose(responseDraft(ctx, last, 'all'))}>
            <Icon name="replyAll" /> Reply all
          </button>
          <button type="button" onClick={() => compose(responseDraft(ctx, last, 'forward'))}>
            <Icon name="forward" /> Forward
          </button>
        </div>
      ) : null}
    </article>
  )
}

/** One message as a card: who and when, its folders, its own actions; the body when expanded. */
function MessageView({
  email,
  expanded,
  onToggle,
}: {
  email: Email
  expanded: boolean
  onToggle: () => void
}): JSX.Element {
  const ctx = useApp()
  const { model, contacts, compose, editDraft, navigate, masked } = ctx
  const identities = useStore(model.store, (s) => s.identities)
  useStore(masked.store, (s) => s.list)
  const maskedTo = masked.of(email.keywords)
  const mailboxes = useStore(model.store, (s) => s.mailboxes)
  const [details, setDetails] = useState(false)
  const { showSource, sourceDialog } = useSource()
  const smime = useSmime(email)
  const from = email.from?.[0] ?? { name: null, email: '' }
  const isDraft = email.keywords.$draft === true
  const flagged = email.keywords.$flagged === true
  const when = email.sentAt ?? email.receivedAt
  const folders = Object.keys(email.mailboxIds).flatMap((id) => mailboxes.find((m) => m.id === id) ?? [])
  const unsubscribe = isDraft ? null : unsubscribeOf(email, { identities })
  const report = (p: Promise<unknown>): void => {
    p.catch((err) => model.notify(errorText(err), true))
  }
  const actions = (e: MouseEvent): void =>
    dropdown(e, 'Message actions', [
      !isDraft && { label: 'Reply', icon: 'reply', run: () => compose(responseDraft(ctx, email, 'reply')) },
      !isDraft && { label: 'Reply all', icon: 'replyAll', run: () => compose(responseDraft(ctx, email, 'all')) },
      !isDraft && { label: 'Forward', icon: 'forward', run: () => compose(responseDraft(ctx, email, 'forward')) },
      '-',
      {
        label: 'Mark unread',
        icon: 'unread',
        run: () => report(model.setKeyword([email.id], '$seen', false, { thread: false })),
      },
      {
        label: flagged ? 'Unflag' : 'Flag',
        icon: 'flag',
        run: () => report(model.setKeyword([email.id], '$flagged', !flagged, { thread: false })),
      },
      contacts.available &&
        !!from.email &&
        !isDraft && {
          label: 'Add to contacts',
          icon: 'contacts',
          run: () =>
            contacts.addSender(from).then(
              ({ id, created }) => {
                model.notify(created ? `Added ${displayName(from)} to contacts` : 'Already in your contacts')
                navigate(formatRoute({ kind: 'contacts', card: id }))
              },
              (err) => model.notify(errorText(err), true),
            ),
        },
      '-',
      {
        label: 'Show source',
        run: () => showSource(email.blobId, emlName(email.subject)),
      },
      {
        label: 'Download as .eml file',
        run: () => report(saveBlob(model, email.blobId, emlName(email.subject), 'message/rfc822')),
      },
    ])
  return (
    <section class={`message${expanded ? ' expanded' : ''}`} data-email={email.id}>
      <div class="message-top">
        <button
          type="button"
          class="message-head"
          aria-expanded={expanded}
          onClick={onToggle}
          onContextMenu={contextMenu(displayName(from), () => (from.email ? addressMenu(ctx, from) : null))}
        >
          <span class="avatar" style={{ '--h': hue(from.email) }}>
            {initials(from)}
          </span>
          <span class="message-meta">
            <span class="line">
              <strong class="sender">{displayName(from)}</strong> <span class="addr">&lt;{from.email}&gt;</span>
            </span>
            {expanded ? null : <span class="line preview">{email.preview}</span>}
          </span>
          <time dateTime={when} title={fullDate(when)}>
            {listDate(when)} <span class="age">({relativeAge(when)})</span>
          </time>
        </button>
        {expanded && email.bodyValues !== undefined ? (
          <span class="card-tools">
            <button
              type="button"
              class={`icon-btn${flagged ? ' on' : ''}`}
              aria-pressed={flagged}
              title={flagged ? 'Unflag this message' : 'Flag this message'}
              onClick={() => report(model.setKeyword([email.id], '$flagged', !flagged, { thread: false }))}
            >
              <Icon name="flag" label="Flag" />
            </button>
            {isDraft ? (
              <button type="button" class="tool" onClick={() => editDraft(email.id)}>
                <Icon name="drafts" /> Edit draft
              </button>
            ) : (
              <button type="button" class="tool" onClick={() => compose(responseDraft(ctx, email, 'reply'))}>
                <Icon name="reply" /> Reply
              </button>
            )}
            <button type="button" class="tool" aria-haspopup="menu" onClick={actions}>
              Actions <Icon name="down" />
            </button>
          </span>
        ) : null}
      </div>
      {expanded ? (
        <div class="recipients">
          to <People list={email.to} />
          {email.cc?.length ? (
            <>
              , cc <People list={email.cc} />
            </>
          ) : null}
          <button type="button" class="link small" aria-expanded={details} onClick={() => setDetails((d) => !d)}>
            {details ? 'Hide details' : 'Details'}
          </button>
          {folders.map((m) => (
            <span key={m.id} class="chip" data-role={m.role ?? undefined}>
              {m.name}
            </span>
          ))}
          {maskedTo ? (
            <span class="chip masked-chip" title={`Sent to your masked address ${maskedTo.email}`}>
              <Icon name="mask" /> {maskedLabel(maskedTo)}
            </span>
          ) : null}
          {unsubscribe ? (
            <button
              type="button"
              class="link small"
              title="Stop getting mail from this mailing list"
              onClick={() =>
                unsubscribe.kind === 'web'
                  ? window.open(unsubscribe.url, '_blank', 'noopener,noreferrer')
                  : compose(unsubscribe.draft)
              }
            >
              Unsubscribe
            </button>
          ) : null}
        </div>
      ) : null}
      {expanded && details ? (
        <dl class="details">
          <dt>From</dt>
          <dd>
            <People list={email.from} />
          </dd>
          <dt>To</dt>
          <dd>
            <People list={email.to} />
          </dd>
          {email.cc?.length ? (
            <>
              <dt>Cc</dt>
              <dd>
                <People list={email.cc} />
              </dd>
            </>
          ) : null}
          {email.bcc?.length ? (
            <>
              <dt>Bcc</dt>
              <dd>
                <People list={email.bcc} />
              </dd>
            </>
          ) : null}
          <dt>Date</dt>
          <dd>{fullDate(when)}</dd>
          <dt>Size</dt>
          <dd>{formatSize(email.size)}</dd>
        </dl>
      ) : null}
      {expanded && email.bodyValues !== undefined ? (
        <>
          <SmimeBanner email={email} result={smime} />
          {smime?.content ? (
            <DecryptedBody
              content={smime.content}
              html={(html, inline) => <HtmlBody html={html} inline={inline} email={email} />}
              text={(text) => <PlainBody text={text} />}
            />
          ) : (
            <>
              <Body email={email} />
              <InviteCards email={email} />
              <Attachments email={email} />
            </>
          )}
        </>
      ) : null}
      {sourceDialog}
    </section>
  )
}

/** A person in a message header: their name, with the menu for people (write to, invite, copy, add to contacts). */
function Person({ a }: { a: EmailAddress }): JSX.Element {
  const ctx = useApp()
  const menu = contextMenu(displayName(a), () => addressMenu(ctx, a))
  return (
    <button type="button" class="person" title={a.email} aria-haspopup="menu" onClick={menu} onContextMenu={menu}>
      {displayName(a)}
    </button>
  )
}

function People({ list }: { list: readonly EmailAddress[] | null | undefined }): JSX.Element {
  return (
    <>
      {(list ?? []).map((a, i) => (
        <Fragment key={`${i}${a.email}`}>
          {i > 0 ? ', ' : ''}
          <Person a={a} />
        </Fragment>
      ))}
    </>
  )
}

function partText(email: Email, parts: readonly EmailBodyPart[] | undefined, type: string): string | null {
  const list = (parts ?? []).filter((p) => p.type === type && p.partId !== null)
  if (list.length === 0) return null
  return list.map((p) => email.bodyValues?.[p.partId as string]?.value ?? '').join('\n')
}

function Body({ email }: { email: Email }): JSX.Element {
  const { model } = useApp()
  const html = partText(email, email.htmlBody, 'text/html')
  // the parts the HTML's `cid:` URLs name, fetched through the client
  const inline = useMemo(
    () => (wanted: readonly string[]) =>
      Promise.all(
        inlineParts([...(email.attachments ?? []), ...(email.htmlBody ?? [])], wanted).map(
          async (p) =>
            [
              (p.cid as string).replace(/^<|>$/g, ''),
              await model.client.download(p.blobId as string, p.name ?? 'inline', p.type),
            ] as const,
        ),
      ),
    [email, model],
  )
  if (html !== null) return <HtmlBody key={email.id} html={html} inline={inline} email={email} />
  const text = partText(email, email.textBody, 'text/plain') ?? ''
  return <PlainBody text={text} />
}

/** Fetches the parts behind the given `cid:` URLs (Content-IDs without angle brackets), as Content-ID and bytes. */
export type Inline = (cids: readonly string[]) => Promise<(readonly [string, Blob])[]>

export function PlainBody({ text }: { text: string }): JSX.Element {
  const blocks = useMemo(() => quoteBlocks(text), [text])
  return (
    <div class="plain-body">
      {blocks.map((b, i) => {
        const content = linkify(b.text).map((s, j) =>
          'url' in s ? (
            <a key={j} href={s.url} target="_blank" rel="noopener noreferrer">
              {s.text}
            </a>
          ) : (
            s.text
          ),
        )
        if (b.level === 0) return <div key={i}>{content}</div>
        return (
          <details key={i} class="quote" style={{ '--level': b.level }}>
            <summary>Quoted text</summary>
            <blockquote>{content}</blockquote>
          </details>
        )
      })}
    </div>
  )
}

/** `inline` fetches the parts behind the given `cid:` URLs, as Content-ID and bytes. */
function HtmlBody({ html, inline, email }: { html: string; inline: Inline; email: Email }): JSX.Element {
  const { model, own, images, sanitise, compose, swipe } = useApp()
  const identities = useStore(model.store, (s) => s.identities)
  const settings = useStore(images.store, (s) => s.settings)
  const [asked, setAsked] = useState(false)
  const [signed, setSigned] = useState<ReadonlyMap<string, string> | null>(null)
  const [cids, setCids] = useState<ReadonlyMap<string, string>>(new Map())
  const urls = useRef<string[]>([])
  const ref = useRef<HTMLIFrameElement>(null)
  const sender = useMemo(() => senderOf(email, trustedAuthservIds(own.client)), [email, own])

  const blocked = useMemo(() => sanitise(html, { cid: (id) => cids.get(id) }), [html, cids, sanitise])
  const result = useMemo(() => {
    const first = signed?.values().next().value
    if (signed === null || first === undefined) return blocked
    const proxy = { source: proxySource(first, location.href), url: (u: string) => signed.get(u) }
    return sanitise(html, { cid: (id) => cids.get(id), proxy })
  }, [blocked, signed, html, cids, sanitise])

  const remote = blocked.remoteUrls.join('\n')
  useEffect(() => {
    if (remote === '' || signed !== null || !images.supported) return
    let alive = true
    const run = async (): Promise<void> => {
      const known = sender !== null && needsKnown(settings, sender) && (await images.known(sender.address))
      if (!asked && !loadsRemoteImages(settings, sender, known)) return
      const map = await images.sign(remote.split('\n'))
      if (alive) setSigned(map)
    }
    run().catch((err) => alive && model.notify(`Images did not load: ${errorText(err)}`, true))
    return () => {
      alive = false
    }
  }, [remote, signed, asked, settings, sender, images, model])

  const allowSender = (address: string): void => {
    images.allowSender(address).then(
      () => setAsked(true),
      (err) => model.notify(errorText(err), true),
    )
  }

  const resize = useRef<ResizeObserver | null>(null)
  useEffect(
    () => () => {
      for (const u of urls.current) URL.revokeObjectURL(u)
      resize.current?.disconnect()
    },
    [],
  )
  const missing = result.missingCids.join('\n')
  useEffect(() => {
    if (missing === '') return
    let alive = true
    inline(missing.split('\n')).then(
      (parts) => {
        if (!alive || parts.length === 0) return
        const pairs = parts.map(([cid, blob]) => {
          const url = URL.createObjectURL(blob)
          urls.current.push(url)
          return [cid, url] as const
        })
        setCids((m) => new Map([...m, ...pairs]))
      },
      () => {},
    )
    return () => {
      alive = false
    }
  }, [missing, inline])

  const onLoad = (): void => {
    const frame = ref.current
    const doc = frame?.contentDocument
    if (frame === null || doc === null || doc === undefined) return
    const fit = (): void => {
      frame.style.height = `${doc.documentElement.scrollHeight + 2}px`
    }
    fit()
    // each load is a new document: the observer of the last one would keep it alive
    resize.current?.disconnect()
    resize.current = new ResizeObserver(fit)
    resize.current.observe(doc.documentElement)
    for (const img of Array.from(doc.images)) img.addEventListener('load', fit)
    swipe.watchFrame(frame)
    doc.addEventListener('click', (e) => {
      const a = (e.target as Element | null)?.closest?.('a')
      const href = a?.getAttribute('href') ?? ''
      if (!href.toLowerCase().startsWith('mailto:')) return
      e.preventDefault()
      const to = safeDecode(href.slice(7).split('?')[0] ?? '')
      compose({
        ...emptyDraft(identities[0]),
        to: parseAddresses(to)
          .map((x) => x.email)
          .join(', '),
      })
    })
  }

  return (
    <div class="html-body">
      {signed === null && blocked.remoteUrls.length > 0 ? (
        <div class="remote-bar">
          <Icon name="image" /> Remote images are blocked to protect your privacy.
          {images.supported ? (
            <span class="remote-actions">
              <button type="button" class="link" onClick={() => setAsked(true)}>
                Load images
              </button>
              {sender !== null ? (
                <button type="button" class="link" onClick={() => allowSender(sender.address)}>
                  Always load from {sender.address}
                </button>
              ) : null}
            </span>
          ) : null}
        </div>
      ) : null}
      <div class="swipe-edge" aria-hidden="true" />
      <iframe
        ref={ref}
        title="Message body"
        sandbox={FRAME_SANDBOX}
        srcDoc={result.document}
        onLoad={onLoad}
        referrerpolicy="no-referrer"
      />
    </div>
  )
}

function Attachments({ email }: { email: Email }): JSX.Element | null {
  const { model, smime } = useApp()
  // with S/MIME on, the banner stands for the signature and envelope parts
  const list = (email.attachments ?? []).filter(
    (a) => (a.disposition !== 'inline' || !a.cid) && !(smime !== null && isSmimePart(a.type, a.name)),
  )
  if (list.length === 0) return null
  return (
    <ul class="attachments" aria-label="Attachments">
      {list.map((a) => (
        <li key={a.partId ?? a.blobId}>
          {a.blobId && previewKind(a.type, a.size) === 'image' ? (
            <ImagePreview blobId={a.blobId} name={a.name ?? 'image'} type={a.type} />
          ) : null}
          <button
            type="button"
            class="attachment"
            onClick={() => {
              if (a.blobId)
                saveBlob(model, a.blobId, a.name ?? 'attachment', a.type).catch((err) =>
                  model.notify(String(err), true),
                )
            }}
          >
            <Icon name="attach" /> <span class="att-name">{a.name ?? 'attachment'}</span>{' '}
            <span class="muted">{formatSize(a.size)}</span>
          </button>
          {a.blobId && previewKind(a.type, a.size) === 'pdf' ? (
            <button
              type="button"
              class="link"
              onClick={() => {
                openPdf(model, a.blobId as string, a.name ?? 'document.pdf').catch((err) =>
                  model.notify(String(err), true),
                )
              }}
            >
              Preview
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

/** A thumbnail from the bytes fetched through the client; `<img>` never runs script. Click to see it larger. */
function ImagePreview({ blobId, name, type }: { blobId: string; name: string; type: string }): JSX.Element | null {
  const { model } = useApp()
  const [url, setUrl] = useState<string | null>(null)
  const [big, setBig] = useState(false)
  useEffect(() => {
    let made: string | null = null
    let alive = true
    model.client.download(blobId, name, type).then(
      (blob) => {
        if (!alive) return
        made = URL.createObjectURL(blob)
        setUrl(made)
      },
      () => {},
    )
    return () => {
      alive = false
      if (made) URL.revokeObjectURL(made)
    }
  }, [blobId, model])
  if (url === null) return null
  return (
    <>
      <button type="button" class="thumb" aria-label={`Preview ${name}`} onClick={() => setBig(true)}>
        <img src={url} alt={name} />
      </button>
      {big ? (
        // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes a modal dialog natively
        <dialog
          class="dialog lightbox"
          open
          aria-label={name}
          onClick={() => setBig(false)}
          onClose={() => setBig(false)}
        >
          <img src={url} alt={name} />
        </dialog>
      ) : null}
    </>
  )
}

/** PDF opens in the browser's own viewer in a new tab; `download` types the blob application/pdf. */
async function openPdf(model: MailModel, blobId: string, name: string): Promise<void> {
  const url = URL.createObjectURL(await model.client.download(blobId, name, 'application/pdf'))
  window.open(url, '_blank', 'noopener')
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
