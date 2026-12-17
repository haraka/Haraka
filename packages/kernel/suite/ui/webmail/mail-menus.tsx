import { type Draft, emptyDraft, forwardDraft, formatAddress, replyDraft } from '../../src/webmail/compose.ts'
import { displayName } from '../../src/webmail/format.ts'
import type { Email, Id, Mailbox } from '../../src/webmail/jmap/types.ts'
import { formatRoute } from '../../src/webmail/routes.ts'
import { errorText, type Row } from '../../src/webmail/state/mail.ts'
import { newEventFor } from './calendar.tsx'
import { type AppContext, saveBlob } from './hooks.ts'
import { copyText, linkTo, type MenuEntry, openInNewTab } from './menu.tsx'
import { replySource } from './smime.tsx'

export type ReplyMode = 'reply' | 'all' | 'forward'

interface Address {
  readonly name: string | null
  readonly email: string
}

/** Reply to, reply all or forward the latest message of `rep`'s thread, from the user's own identities. */
export async function replyTo(ctx: AppContext, rep: Id, mode: ReplyMode): Promise<void> {
  const last = await ctx.model.latestMessage(rep)
  if (last === undefined || last.bodyValues === undefined) return
  ctx.compose(responseDraft(ctx, last, mode))
}

/**
 * The draft replying to or forwarding `email`, from the user's own identities. With S/MIME on, it quotes an
 * encrypted message's decrypted text, leaves the S/MIME parts out, and is encrypted again.
 */
export function responseDraft(ctx: AppContext, email: Email, mode: ReplyMode): Draft {
  const opts = { identities: ctx.own.state.identities }
  const result = ctx.smime?.opened(email) ?? null
  const source = ctx.smime === null ? email : replySource(email, result)
  const draft = mode === 'forward' ? forwardDraft(source, opts) : replyDraft(source, mode === 'all', opts)
  if (result?.encrypted !== true) return draft
  const from = opts.identities.find((i) => i.id === draft.identityId)?.email ?? ''
  return { ...draft, smime: { sign: ctx.smime?.canSign(from) === true, encrypt: true } }
}

/** A filename for the original message: the subject without the characters file systems refuse. */
export const emlName = (subject: string | null | undefined): string =>
  `${(subject || 'message').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80)}.eml`

/**
 * The menu of a conversation row. It acts on what the toolbar acts on (`model.targets()`): the selection when the
 * row is in it, else this row, which the caller makes the cursor first.
 */
export function rowMenu(ctx: AppContext, row: Row, showSource: () => void): MenuEntry[] {
  const { model, navigate } = ctx
  const s = model.state
  const targets = model.targets()
  const single = targets.length === 1
  const rights = model.rights
  const view = s.view
  const here = s.mailboxes.find((m) => m.id === view.mailboxId)
  const role = view.search === '' ? (here?.role ?? null) : null
  const rows = targets.flatMap((id) => {
    const i = model.indexOf(id)
    const r = i === -1 ? undefined : model.row(i)
    return r === undefined ? [] : [r]
  })
  const anyUnread = rows.some((r) => r.unread)
  const allFlagged = rows.length > 0 && rows.every((r) => r.flagged)
  const email = row.email
  const from = email.from?.[0]
  const link = formatRoute({
    kind: 'mail',
    mailboxId: view.mailboxId,
    search: view.search,
    thread: email.id,
    account: ctx.account ?? undefined,
  })
  const isDraft = email.keywords.$draft === true
  const act = (p: Promise<unknown>): void => {
    p.catch((err) => model.notify(errorText(err), true))
  }
  return [
    single && {
      label: isDraft ? 'Edit draft' : 'Open',
      icon: isDraft ? 'drafts' : 'mail',
      hint: 'Enter',
      run: () => (isDraft ? ctx.editDraft(email.id) : navigate(link)),
    },
    single && { label: 'Open in new tab', run: () => openInNewTab(link) },
    single && {
      label: 'Copy link',
      run: () => copyText(linkTo(link), model.notify.bind(model), 'Link'),
    },
    '-',
    single && !isDraft && { label: 'Reply', icon: 'reply', hint: 'r', run: () => act(replyTo(ctx, email.id, 'reply')) },
    single &&
      !isDraft && { label: 'Reply all', icon: 'replyAll', hint: 'a', run: () => act(replyTo(ctx, email.id, 'all')) },
    single &&
      !isDraft && { label: 'Forward', icon: 'forward', hint: 'f', run: () => act(replyTo(ctx, email.id, 'forward')) },
    '-',
    rights.mayRemoveItems &&
      role !== 'archive' && { label: 'Archive', icon: 'archive', hint: 'e', run: () => act(model.archive(targets)) },
    rights.mayRemoveItems && {
      label: role === 'trash' ? 'Delete forever' : 'Delete',
      icon: 'trash',
      hint: '#',
      danger: role === 'trash',
      run: () => act(model.remove(targets)),
    },
    rights.mayRemoveItems && { label: 'Move to', icon: 'move', items: moveItems(ctx, targets) },
    '-',
    rights.maySetSeen && {
      label: anyUnread ? 'Mark read' : 'Mark unread',
      icon: 'unread',
      hint: anyUnread ? 'Shift+I' : 'Shift+U',
      run: () => act(model.setKeyword(targets, '$seen', anyUnread)),
    },
    rights.maySetKeywords && {
      label: allFlagged ? 'Unflag' : 'Flag',
      icon: 'flag',
      hint: 's',
      run: () => act(model.toggleFlag(targets)),
    },
    rights.mayRemoveItems &&
      role !== 'junk' && { label: 'Report spam', icon: 'spam', hint: '!', run: () => act(model.markSpam(targets)) },
    rights.mayRemoveItems &&
      role === 'junk' &&
      model.mailbox('inbox') && {
        label: 'Not spam',
        icon: 'inbox',
        run: () => act(model.move(targets, model.mailbox('inbox')?.id as Id)),
      },
    '-',
    single &&
      !!from?.email && {
        label: `Find mail from ${displayName(from)}`,
        icon: 'search',
        run: () => navigate(formatRoute({ kind: 'mail', mailboxId: null, search: `from:${from.email}`, thread: null })),
      },
    single && { label: 'Show source', run: showSource },
    single && {
      label: 'Download as .eml file',
      run: () => act(saveBlob(model, email.blobId, emlName(email.subject), 'message/rfc822')),
    },
  ]
}

export function moveItems(ctx: AppContext, targets: readonly Id[]): MenuEntry[] {
  const { model } = ctx
  const s = model.state
  return s.tree
    .filter((t) => t.mailbox.id !== s.view.mailboxId && t.mailbox.myRights?.mayAddItems !== false)
    .map((t) => ({
      label: `${'  '.repeat(t.depth)}${t.mailbox.name}`,
      run: () => model.move(targets, t.mailbox.id).catch((err) => model.notify(errorText(err), true)),
    }))
}

/** The menu of a person in a message: the sender or a recipient. */
export function addressMenu(ctx: AppContext, a: Address): MenuEntry[] {
  const { model, own, contacts, calendar, navigate } = ctx
  const notify = own.notify.bind(own)
  const full = formatAddress(a)
  return [
    {
      label: 'Write to',
      icon: 'compose',
      run: () => ctx.compose({ ...emptyDraft(own.state.identities[0]), to: `${full}, ` }),
    },
    calendar.available && {
      label: 'Invite to an event',
      icon: 'calendar',
      run: () => newEventFor(ctx, { participants: full }),
    },
    {
      label: 'Find mail',
      icon: 'search',
      run: () =>
        navigate(
          formatRoute({ kind: 'mail', mailboxId: null, search: `from:${a.email} OR to:${a.email}`, thread: null }),
        ),
    },
    '-',
    { label: 'Copy address', run: () => copyText(a.email, notify, 'Address') },
    !!a.name && { label: 'Copy name and address', run: () => copyText(full, notify, 'Name and address') },
    contacts.available && '-',
    contacts.available && {
      label: 'Add to contacts',
      icon: 'contacts',
      run: () =>
        contacts.addSender(a).then(
          ({ id, created }) => {
            notify(created ? `Added ${displayName(a)} to contacts` : 'Already in your contacts')
            navigate(formatRoute({ kind: 'contacts', card: id }))
          },
          (err) => model.notify(errorText(err), true),
        ),
    },
  ]
}

/** The menu of a folder in the sidebar. `onRename` starts the in-place rename; `onShare` opens the Share dialog. */
export function folderMenu(
  ctx: AppContext,
  m: Mailbox,
  opts: { onRename: () => void; onShare: (() => void) | null; onNewFolder: (parentId: Id) => void },
): MenuEntry[] {
  const { model, navigate } = ctx
  const hash = `#/mailbox/${m.id}`
  const rights = m.myRights
  return [
    { label: 'Open', icon: 'folder', run: () => navigate(hash) },
    { label: 'Open in new tab', run: () => openInNewTab(hash) },
    { label: 'Copy link', run: () => copyText(linkTo(hash), model.notify.bind(model), 'Link') },
    '-',
    rights?.mayCreateChild !== false && {
      label: 'New folder inside…',
      icon: 'plus',
      run: () => opts.onNewFolder(m.id),
    },
    {
      label: 'Rename…',
      icon: 'drafts',
      disabled: m.role !== null || rights?.mayRename === false,
      run: opts.onRename,
    },
    opts.onShare && { label: 'Share…', icon: 'share', run: opts.onShare },
    '-',
    rights?.maySetSeen !== false && {
      label: 'Mark all as read',
      icon: 'readAll',
      hint: 'Shift+C',
      disabled: m.unreadEmails === 0,
      run: () => {
        model.markAllRead(m.id).catch(() => {})
      },
    },
    '-',
    {
      label: 'Delete…',
      icon: 'trash',
      danger: true,
      disabled: m.role !== null || rights?.mayDelete === false,
      run: () => {
        if (window.confirm(`Delete the folder "${m.name}"?`)) model.destroyMailbox(m.id)
      },
    },
  ]
}
