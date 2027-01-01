import { type Draft, emptyDraft, forwardDraft, formatAddress, replyDraft } from '../../src/webmail/compose.ts'
import { displayName, localeTag } from '../../src/webmail/format.ts'
import type { Email, Id, Mailbox } from '../../src/webmail/jmap/types.ts'
import { formatRoute } from '../../src/webmail/routes.ts'
import { folderLabel } from '../../src/webmail/folders.ts'
import { errorText, type Row } from '../../src/webmail/state/mail.ts'
import { newEventFor } from './calendar.tsx'
import { askConfirm } from './dialogs.tsx'
import { type AppContext, saveBlob } from './hooks.ts'
import { labelItems } from './labels.tsx'
import { labelsText } from './labels.i18n.ts'
import { mail } from './mail.i18n.ts'
import { copyText, linkTo, type MenuEntry, openInNewTab } from './menu.tsx'
import { shell } from './shell.i18n.ts'
import { openSnooze } from './snooze.tsx'
import { snooze } from '../../src/webmail/snooze.i18n.ts'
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
  const opts = { identities: ctx.own.state.identities, locale: localeTag() }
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
  const canLabel = ctx.account === null && ctx.labels.supported && rights.maySetKeywords
  const act = (p: Promise<unknown>): void => {
    p.catch((err) => model.notify(errorText(err), true))
  }
  return [
    single && {
      label: isDraft ? mail.t('action.editDraft') : mail.t('action.open'),
      icon: isDraft ? 'drafts' : 'mail',
      hint: 'Enter',
      run: () => (isDraft ? ctx.editDraft(email.id) : navigate(link)),
    },
    single && { label: mail.t('action.openInTab'), run: () => openInNewTab(link) },
    single && {
      label: mail.t('action.copyLink'),
      run: () => copyText(linkTo(link), model.notify.bind(model), 'Link'),
    },
    '-',
    single &&
      !isDraft && {
        label: mail.t('action.reply'),
        icon: 'reply',
        hint: 'r',
        run: () => act(replyTo(ctx, email.id, 'reply')),
      },
    single &&
      !isDraft && {
        label: mail.t('action.replyAll'),
        icon: 'replyAll',
        hint: 'a',
        run: () => act(replyTo(ctx, email.id, 'all')),
      },
    single &&
      !isDraft && {
        label: mail.t('action.forward'),
        icon: 'forward',
        hint: 'f',
        run: () => act(replyTo(ctx, email.id, 'forward')),
      },
    '-',
    rights.mayRemoveItems &&
      role !== 'archive' && {
        label: mail.t('action.archive'),
        icon: 'archive',
        hint: 'e',
        run: () => act(model.archive(targets)),
      },
    rights.mayRemoveItems && {
      label: model.removeDestroys(targets) ? mail.t('action.deleteForever') : mail.t('action.delete'),
      icon: 'trash',
      hint: '#',
      danger: model.removeDestroys(targets),
      run: () => act(model.remove(targets)),
    },
    rights.mayRemoveItems && { label: mail.t('action.moveTo'), icon: 'move', items: moveItems(ctx, targets) },
    rights.mayRemoveItems &&
      model.maxSnooze > 0 && {
        label: snooze.t('action.snooze'),
        icon: 'snooze',
        hint: 'b',
        run: () => openSnooze(model, targets),
      },
    rights.mayRemoveItems &&
      role === 'snoozed' && {
        label: snooze.t('action.unsnooze'),
        icon: 'undo',
        run: () => act(model.unsnooze(targets)),
      },
    '-',
    rights.maySetSeen && {
      label: anyUnread ? mail.t('action.markRead') : mail.t('action.markUnread'),
      icon: 'unread',
      hint: anyUnread ? 'Shift+I' : 'Shift+U',
      run: () => act(model.setKeyword(targets, '$seen', anyUnread)),
    },
    rights.maySetKeywords && {
      label: allFlagged ? mail.t('action.unflag') : mail.t('action.flag'),
      icon: 'flag',
      hint: 's',
      run: () => act(model.toggleFlag(targets)),
    },
    canLabel && { label: labelsText.t('section'), icon: 'tag', hint: 'l', items: labelItems(ctx, targets) },
    rights.mayRemoveItems &&
      role !== 'junk' && {
        label: mail.t('action.reportSpam'),
        icon: 'spam',
        hint: '!',
        run: () => act(model.markSpam(targets)),
      },
    rights.mayRemoveItems &&
      role === 'junk' &&
      model.mailbox('inbox') && {
        label: mail.t('action.notSpam'),
        icon: 'inbox',
        run: () => act(model.move(targets, model.mailbox('inbox')?.id as Id)),
      },
    '-',
    single &&
      !!from?.email && {
        label: mail.t('menu.findFrom', { name: displayName(from) }),
        icon: 'search',
        run: () => navigate(formatRoute({ kind: 'mail', mailboxId: null, search: `from:${from.email}`, thread: null })),
      },
    single && { label: mail.t('action.showSource'), run: showSource },
    single && {
      label: mail.t('action.downloadEml'),
      run: () => act(saveBlob(model, email.blobId, emlName(email.subject), 'message/rfc822')),
    },
  ]
}

export function moveItems(ctx: AppContext, targets: readonly Id[]): MenuEntry[] {
  const { model } = ctx
  const s = model.state
  return s.tree
    .filter(
      (t) =>
        t.mailbox.id !== s.view.mailboxId && t.mailbox.role !== 'snoozed' && t.mailbox.myRights?.mayAddItems !== false,
    )
    .map((t) => ({
      label: `${'  '.repeat(t.depth)}${folderLabel(t.mailbox)}`,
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
      label: mail.t('menu.writeTo'),
      icon: 'compose',
      run: () => ctx.compose({ ...emptyDraft(own.state.identities[0]), to: `${full}, ` }),
    },
    calendar.available && {
      label: mail.t('menu.invite'),
      icon: 'calendar',
      run: () => newEventFor(ctx, { participants: full }),
    },
    {
      label: mail.t('menu.findMail'),
      icon: 'search',
      run: () =>
        navigate(
          formatRoute({ kind: 'mail', mailboxId: null, search: `from:${a.email} OR to:${a.email}`, thread: null }),
        ),
    },
    '-',
    { label: mail.t('menu.copyAddress'), run: () => copyText(a.email, notify, 'Address') },
    !!a.name && {
      label: mail.t('menu.copyNameAddress'),
      run: () => copyText(full, notify, 'Name and address'),
    },
    contacts.available && '-',
    contacts.available && {
      label: mail.t('action.addToContacts'),
      icon: 'contacts',
      run: () =>
        contacts.addSender(a).then(
          ({ id, created }) => {
            notify(created ? mail.t('message.contactAdded', { name: displayName(a) }) : mail.t('message.contactKnown'))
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
    { label: mail.t('action.open'), icon: 'folder', run: () => navigate(hash) },
    { label: mail.t('action.openInTab'), run: () => openInNewTab(hash) },
    {
      label: mail.t('action.copyLink'),
      run: () => copyText(linkTo(hash), model.notify.bind(model), 'Link'),
    },
    '-',
    rights?.mayCreateChild !== false && {
      label: mail.t('folder.newInside'),
      icon: 'plus',
      run: () => opts.onNewFolder(m.id),
    },
    {
      label: mail.t('folder.rename'),
      icon: 'drafts',
      disabled: m.role !== null || rights?.mayRename === false,
      run: opts.onRename,
    },
    opts.onShare && { label: mail.t('folder.share'), icon: 'share', run: opts.onShare },
    '-',
    rights?.maySetSeen !== false && {
      label: mail.t('action.markAllRead'),
      icon: 'readAll',
      hint: 'Shift+C',
      disabled: m.unreadEmails === 0,
      run: () => {
        model.markAllRead(m.id).catch(() => {})
      },
    },
    '-',
    {
      label: mail.t('folder.delete'),
      icon: 'trash',
      danger: true,
      disabled: m.role !== null || rights?.mayDelete === false,
      run: () => {
        askConfirm({
          title: shell.t('folder.delete.title', { name: m.name }),
          confirm: shell.t('folder.delete.confirm'),
          danger: true,
        })
          .then((sure) => sure && model.destroyMailbox(m.id))
          .catch(() => {})
      },
    },
  ]
}
