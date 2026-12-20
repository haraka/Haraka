import { Address as EmailAddress } from '@haraka/email-address'
import { htmlToText as indexedHtmlToText } from '@haraka/message-index'
import type { JsonSchema } from '../schema.ts'
import { complete, HISTORY_NOTES, type Tool, type ToolContext, ToolError, untrusted } from '../tools.ts'
import { get, inWindow, type Jmap, type JmapBackend, jmapFor, setErrors, USING, withAccount } from './backend.ts'

interface Address {
  readonly name: string | null
  readonly email: string
}

const str = (description: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({
  type: 'string',
  description,
  ...extra,
})
const addresses = (description: string): JsonSchema => ({
  type: 'array',
  description,
  items: { type: 'string', maxLength: 320 },
  maxItems: 100,
})
const ids = (description: string): JsonSchema => ({
  type: 'array',
  description,
  items: { type: 'string', maxLength: 255 },
  maxItems: 500,
})
const MAILBOX_REF = 'A mailbox id, a role (inbox, archive, drafts, sent, trash, junk) or a mailbox name'

/** `s` is exactly one RFC 5321 mailbox (`user@domain`, no angle brackets). */
const isMailbox = (s: string): boolean => {
  try {
    return s !== '' && new EmailAddress(s).address === s
  } catch {
    return false
  }
}

/** `Name <a@b>` or `a@b`. */
export function parseAddress(text: string): Address {
  const t = text.trim()
  const lt = t.lastIndexOf('<')
  if (lt >= 0 && t.endsWith('>')) {
    const name = t.slice(0, lt).trim().replace(/^"/, '').replace(/"$/, '')
    const email = t.slice(lt + 1, -1)
    if (!/["<]/.test(name) && isMailbox(email)) return { name: name || null, email }
  }
  const email = t
  if (!isMailbox(email)) throw new ToolError(`not an email address: ${text}`)
  return { name: null, email }
}

const formatAddresses = (list: unknown): string[] =>
  Array.isArray(list) ? (list as Address[]).map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)) : []

/** RFC 8620 UTCDate from `YYYY-MM-DD` or an RFC 3339 date-time. */
export function utcDate(text: string): string {
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00Z` : text)
  if (Number.isNaN(t)) throw new ToolError(`not a date: ${text}`)
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** A readable text form of an HTML body when a message has no text part. */
export const htmlToText = (html: string): string =>
  indexedHtmlToText(html)
    .replace(/ {2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

const cut = (text: string, max: number) =>
  text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false }

interface MailboxInfo {
  readonly id: string
  readonly name: string
  readonly role: string | null
  readonly parentId: string | null
}

async function mailboxes(jmap: Jmap): Promise<MailboxInfo[]> {
  const r = await jmap.run(USING.mail, [['Mailbox/get', { properties: ['id', 'name', 'role', 'parentId'] }, 'm']])
  return get(r, 'm').list as MailboxInfo[]
}

/** A mailbox by id, role or name; a missing role mailbox (archive, trash, drafts, sent) is created. */
export async function resolveMailbox(jmap: Jmap, ref: string, create = true): Promise<string> {
  const list = await mailboxes(jmap)
  const lower = ref.toLowerCase()
  const found =
    list.find((m) => m.id === ref) ??
    list.find((m) => m.role === lower) ??
    list.find((m) => m.name.toLowerCase() === lower)
  if (found) return found.id
  const names: Readonly<Record<string, string>> = { archive: 'Archive', trash: 'Trash', drafts: 'Drafts', sent: 'Sent' }
  const name = names[lower]
  if (!create || !name) throw new ToolError(`no mailbox ${ref}`)
  const r = await jmap.run(USING.mail, [['Mailbox/set', { create: { m: { name, role: lower } } }, 's']])
  const created = (get(r, 's').created as Record<string, { id: string }> | undefined)?.m
  if (!created) throw new ToolError(`cannot create the ${lower} mailbox: ${setErrors(get(r, 's'))}`)
  return created.id
}

const SUMMARY = [
  'id',
  'threadId',
  'mailboxIds',
  'keywords',
  'from',
  'to',
  'subject',
  'receivedAt',
  'preview',
  'hasAttachment',
  'size',
]

const summary = (e: Record<string, unknown>) => ({
  id: e.id,
  threadId: e.threadId,
  mailboxIds: Object.keys(e.mailboxIds as object),
  unread: !(e.keywords as Record<string, boolean> | undefined)?.$seen,
  flagged: (e.keywords as Record<string, boolean> | undefined)?.$flagged === true,
  from: formatAddresses(e.from),
  to: formatAddresses(e.to),
  subject: e.subject,
  receivedAt: e.receivedAt,
  preview: e.preview,
  hasAttachment: e.hasAttachment,
  size: e.size,
})

function bodyText(e: Record<string, unknown>, max: number) {
  const values = e.bodyValues as Record<string, { value: string }>
  const parts = (kind: 'textBody' | 'htmlBody', type: string) =>
    (e[kind] as { partId: string; type: string }[])
      .filter((p) => p.type === type && values[p.partId])
      .map((p) => (values[p.partId] as { value: string }).value)
  const text = parts('textBody', 'text/plain')
  const html = parts('htmlBody', 'text/html').map(htmlToText)
  return cut((text.length ? text : html).join('\n\n'), max)
}

const attachments = (e: Record<string, unknown>) =>
  (e.attachments as Record<string, unknown>[]).map((a) => ({
    name: a.name ?? null,
    type: a.type,
    size: a.size,
    blobId: a.blobId,
  }))

function full(e: Record<string, unknown>, max: number, headers: boolean) {
  const body = bodyText(e, max)
  return {
    ...summary(e),
    cc: formatAddresses(e.cc),
    replyTo: formatAddresses(e.replyTo),
    sentAt: e.sentAt,
    messageId: (e.messageId as string[] | null)?.[0] ?? null,
    inReplyTo: e.inReplyTo ?? null,
    body: body.text,
    bodyTruncated: body.truncated,
    attachments: attachments(e),
    ...(headers
      ? { headers: (e.headers as { name: string; value: string }[]).slice(0, 200).map((h) => `${h.name}:${h.value}`) }
      : {}),
  }
}

const BODY = ['textBody', 'htmlBody', 'bodyValues', 'attachments', 'cc', 'replyTo', 'sentAt', 'messageId', 'inReplyTo']

const read = { readOnlyHint: true, openWorldHint: false } as const

const historyNote = (jmap: Jmap) =>
  jmap.historyDays === null ? {} : { historyLimit: HISTORY_NOTES.mail(jmap.historyDays) }

/** `confirmSend`: mcp.ini `[send] confirm`, ask the user through elicitation before mail_send sends. */
export function mailTools(
  backend: JmapBackend,
  opts: { readonly confirmSend: boolean } = { confirmSend: true },
): Tool[] {
  const open = (ctx: ToolContext, args: Record<string, unknown>) => jmapFor(backend, ctx, args.account)

  const search: Tool = {
    name: 'mail_search',
    title: 'Search mail',
    description:
      'Search the mailbox. Returns summaries (sender, subject, date, preview), newest first. Use mail_get_email for a full message.',
    scope: 'mail:read',
    history: 'mail',
    annotations: read,
    inputSchema: {
      type: 'object',
      properties: {
        text: str('Words anywhere in the message (headers and body)', { maxLength: 500 }),
        from: str('Sender address or name contains', { maxLength: 320 }),
        to: str('Recipient address or name contains', { maxLength: 320 }),
        subject: str('Subject contains', { maxLength: 500 }),
        mailbox: str(MAILBOX_REF),
        after: str('Received on or after (YYYY-MM-DD or RFC 3339)'),
        before: str('Received before (YYYY-MM-DD or RFC 3339)'),
        unread: { type: 'boolean', description: 'Only unread (true) or read (false) messages' },
        flagged: { type: 'boolean', description: 'Only flagged (true) or unflagged (false) messages' },
        hasAttachment: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Most results (default 20)' },
        position: { type: 'integer', minimum: 0, description: 'Skip this many results (paging)' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      const filter: Record<string, unknown> = {}
      for (const k of ['text', 'from', 'to', 'subject'] as const) if (typeof args[k] === 'string') filter[k] = args[k]
      if (typeof args.mailbox === 'string') filter.inMailbox = await resolveMailbox(jmap, args.mailbox, false)
      const after = typeof args.after === 'string' ? utcDate(args.after) : null
      const start = jmap.since
      if (after !== null || start !== null)
        filter.after = after !== null && (start === null || after > start) ? after : start
      if (typeof args.before === 'string') filter.before = utcDate(args.before)
      if (args.unread === true) filter.notKeyword = '$seen'
      if (args.unread === false) filter.hasKeyword = '$seen'
      const conditions: Record<string, unknown>[] = [filter]
      if (args.flagged === true) conditions.push({ hasKeyword: '$flagged' })
      if (args.flagged === false) conditions.push({ notKeyword: '$flagged' })
      if (typeof args.hasAttachment === 'boolean') conditions.push({ hasAttachment: args.hasAttachment })
      const limit = Math.min(Number(args.limit ?? 20), ctx.limits.maxResults)
      const r = await jmap.run(USING.mail, [
        [
          'Email/query',
          {
            filter: conditions.length === 1 ? filter : { operator: 'AND', conditions },
            sort: [{ property: 'receivedAt', isAscending: false }],
            position: Number(args.position ?? 0),
            limit,
            calculateTotal: true,
          },
          'q',
        ],
        ['Email/get', { '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: SUMMARY }, 'g'],
      ])
      return untrusted({
        total: get(r, 'q').total,
        position: get(r, 'q').position,
        emails: (get(r, 'g').list as Record<string, unknown>[]).map(summary),
        ...historyNote(jmap),
      })
    },
  }

  const getEmail: Tool = {
    name: 'mail_get_email',
    title: 'Read an email',
    description: 'One message: addresses, subject, dates, the text body (size-capped) and the attachment list.',
    scope: 'mail:read',
    history: 'mail',
    annotations: read,
    inputSchema: {
      type: 'object',
      properties: {
        emailId: str('The email id from mail_search', { maxLength: 255 }),
        headers: { type: 'boolean', description: 'Also return the raw header fields' },
      },
      required: ['emailId'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      const r = await jmap.run(USING.mail, [
        [
          'Email/get',
          {
            ids: [args.emailId],
            properties: [...SUMMARY, ...BODY, ...(args.headers === true ? ['headers'] : [])],
            fetchTextBodyValues: true,
            fetchHTMLBodyValues: true,
            maxBodyValueBytes: ctx.limits.maxBodyChars * 4,
          },
          'g',
        ],
      ])
      const email = inWindow(jmap, get(r, 'g').list as Record<string, unknown>[])[0]
      if (!email) throw new ToolError(`no email ${String(args.emailId)}`)
      return untrusted({ email: full(email, ctx.limits.maxBodyChars, args.headers === true) })
    },
  }

  const getThread: Tool = {
    name: 'mail_get_thread',
    title: 'Read a conversation',
    description: 'Every message of a thread, oldest first, with text bodies (each size-capped).',
    scope: 'mail:read',
    history: 'mail',
    annotations: read,
    inputSchema: {
      type: 'object',
      properties: {
        threadId: str('The thread id', { maxLength: 255 }),
        emailId: str('Or any email of the thread', { maxLength: 255 }),
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      let threadId = args.threadId as string | undefined
      if (!threadId && typeof args.emailId === 'string') {
        const r = await jmap.run(USING.mail, [
          ['Email/get', { ids: [args.emailId], properties: ['threadId', 'receivedAt'] }, 'g'],
        ])
        threadId = inWindow(jmap, get(r, 'g').list as Record<string, unknown>[])[0]?.threadId as string | undefined
      }
      if (!threadId) throw new ToolError('give threadId or an existing emailId')
      const perEmail = Math.max(500, Math.floor(ctx.limits.maxBodyChars / 4))
      const t = await jmap.run(USING.mail, [['Thread/get', { ids: [threadId] }, 't']])
      const thread = (get(t, 't').list as { emailIds: string[] }[])[0]
      if (!thread) throw new ToolError(`no thread ${threadId}`)
      // a thread lists its emails oldest first, so the newest ones hold every email inside the window
      const fetched = await jmap.get(USING.mail, 'Email/get', thread.emailIds.slice(-ctx.limits.maxResults), {
        properties: [...SUMMARY, ...BODY],
        fetchTextBodyValues: true,
        fetchHTMLBodyValues: true,
        maxBodyValueBytes: perEmail * 4,
      })
      const emails = inWindow(jmap, fetched)
      if (!emails.length) throw new ToolError(`no thread ${threadId}`)
      return untrusted({ threadId, emails: emails.map((e) => full(e, perEmail, false)), ...historyNote(jmap) })
    },
  }

  const listMailboxes: Tool = {
    name: 'mail_list_mailboxes',
    title: 'List mailboxes',
    description: 'Every mailbox (folder) with its role and message counts.',
    scope: 'mail:read',
    history: 'mail',
    annotations: read,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      // the server's counts cover all mail; a limited connection gets none (mail_search counts inside the window)
      const counts = jmap.historyDays === null ? ['totalEmails', 'unreadEmails'] : []
      const r = await jmap.run(USING.mail, [
        ['Mailbox/get', { properties: ['id', 'name', 'parentId', 'role', ...counts] }, 'm'],
      ])
      return complete({
        mailboxes: get(r, 'm').list,
        ...(counts.length ? {} : { historyLimit: `${historyNote(jmap).historyLimit} Message counts are left out.` }),
      })
    },
  }

  const composeSchema = {
    to: addresses('Recipients: "Name <a@b>" or "a@b"'),
    cc: addresses('Cc recipients'),
    bcc: addresses('Bcc recipients'),
    subject: str('Subject', { maxLength: 998 }),
    body: str('Plain text body', { maxLength: 1_000_000 }),
    inReplyTo: str('Email id this replies to: sets In-Reply-To and References', { maxLength: 255 }),
    from: str(
      'Send as this address: one of your identities, or an account you may send as; default your primary address',
      {
        maxLength: 320,
      },
    ),
  } satisfies Record<string, JsonSchema>

  /** The Email/set create object for a draft. */
  async function draftObject(jmap: Jmap, args: Record<string, unknown>) {
    const list = (k: string) => ((args[k] as string[] | undefined) ?? []).map(parseAddress)
    const identities = get(await jmap.run(USING.submission, [['Identity/get', {}, 'i']]), 'i').list as {
      id: string
      email: string
      name: string
    }[]
    const from = typeof args.from === 'string' ? parseAddress(args.from) : null
    const fromAddress = from?.email.toLowerCase() ?? null
    // another address (an account the caller may send as) goes out with the primary identity; submission checks it
    const identity = identities.find((i) => i.email.toLowerCase() === fromAddress) ?? identities[0]
    if (!identity) throw new ToolError('no identity')
    let subject = typeof args.subject === 'string' ? args.subject : ''
    const reply: Record<string, unknown> = {}
    if (typeof args.inReplyTo === 'string') {
      const r = await jmap.run(USING.mail, [
        ['Email/get', { ids: [args.inReplyTo], properties: ['messageId', 'references', 'subject', 'receivedAt'] }, 'o'],
      ])
      const orig = inWindow(jmap, get(r, 'o').list as Record<string, unknown>[])[0] as
        | { messageId: string[] | null; references: string[] | null; subject: string | null }
        | undefined
      if (!orig) throw new ToolError(`no email ${args.inReplyTo}`)
      if (orig.messageId?.length) {
        reply.inReplyTo = orig.messageId
        reply.references = [...(orig.references ?? []), ...orig.messageId]
      }
      if (!subject) subject = /^re:/i.test(orig.subject ?? '') ? (orig.subject as string) : `Re: ${orig.subject ?? ''}`
    }
    return {
      identity,
      email: {
        mailboxIds: { [await resolveMailbox(jmap, 'drafts')]: true },
        keywords: { $draft: true, $seen: true },
        from: [
          from && from.email.toLowerCase() !== identity.email.toLowerCase()
            ? from
            : { name: identity.name || null, email: identity.email },
        ],
        ...(list('to').length ? { to: list('to') } : {}),
        ...(list('cc').length ? { cc: list('cc') } : {}),
        ...(list('bcc').length ? { bcc: list('bcc') } : {}),
        subject,
        ...reply,
        bodyStructure: { type: 'text/plain', partId: 'body' },
        bodyValues: { body: { value: typeof args.body === 'string' ? args.body : '' } },
      },
    }
  }

  const saveDraft: Tool = {
    name: 'mail_save_draft',
    title: 'Save a draft',
    description:
      'Create a draft in Drafts, or replace an existing draft (draftId). Nothing is sent; the user can review it in their mail client.',
    scope: 'mail:write',
    history: 'mail',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { ...composeSchema, draftId: str('A draft to replace', { maxLength: 255 }) },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      if (typeof args.draftId === 'string') {
        const check = await jmap.run(USING.mail, [
          ['Email/get', { ids: [args.draftId], properties: ['keywords', 'receivedAt'] }, 'd'],
        ])
        const existing = inWindow(jmap, get(check, 'd').list as Record<string, unknown>[])[0] as
          | { keywords?: Record<string, boolean> }
          | undefined
        if (!existing?.keywords?.$draft) throw new ToolError(`draft not saved: no draft ${args.draftId}`)
      }
      const { email } = await draftObject(jmap, args)
      const r = await jmap.run(USING.mail, [
        [
          'Email/set',
          { create: { d: email }, ...(typeof args.draftId === 'string' ? { destroy: [args.draftId] } : {}) },
          's',
        ],
      ])
      const s = get(r, 's')
      const created = (s.created as Record<string, { id: string; threadId: string }> | undefined)?.d
      const failed = setErrors(s)
      if (!created || failed) throw new ToolError(`draft not saved: ${failed}`)
      return complete({ draftId: created.id, threadId: created.threadId, replaced: args.draftId ?? null })
    },
  }

  const update: Tool = {
    name: 'mail_update',
    title: 'Move or flag mail',
    description: 'Move messages to a mailbox (moveTo, e.g. "archive"), and mark them read/unread or flagged/unflagged.',
    scope: 'mail:write',
    history: 'mail',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        emailIds: ids('Emails to change'),
        moveTo: str(MAILBOX_REF),
        read: { type: 'boolean', description: 'Mark read (true) or unread (false)' },
        flagged: { type: 'boolean', description: 'Flag (true) or unflag (false)' },
      },
      required: ['emailIds'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      const patch: Record<string, unknown> = {}
      if (typeof args.moveTo === 'string') patch.mailboxIds = { [await resolveMailbox(jmap, args.moveTo)]: true }
      if (typeof args.read === 'boolean') patch['keywords/$seen'] = args.read || null
      if (typeof args.flagged === 'boolean') patch['keywords/$flagged'] = args.flagged || null
      if (!Object.keys(patch).length) throw new ToolError('nothing to change: give moveTo, read or flagged')
      return complete(await patchEmails(jmap, args.emailIds as string[], patch))
    },
  }

  const trash: Tool = {
    name: 'mail_trash',
    title: 'Move mail to Trash',
    description: 'Move messages to Trash. They are not deleted for good; the user can restore them.',
    scope: 'mail:write',
    history: 'mail',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { emailIds: ids('Emails to move to Trash') },
      required: ['emailIds'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      const trashId = await resolveMailbox(jmap, 'trash')
      return complete(await patchEmails(jmap, args.emailIds as string[], { mailboxIds: { [trashId]: true } }))
    },
  }

  const send: Tool = {
    name: 'mail_send',
    title: 'Send an email',
    description:
      'Send a saved draft (draftId) or a new message (to, subject, body). The client may ask the user to confirm recipients and subject first. The sent copy is filed in Sent.',
    scope: 'mail:send',
    history: 'mail',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: { ...composeSchema, draftId: str('A saved draft to send', { maxLength: 255 }) },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      const composing = typeof args.draftId !== 'string'
      if (composing && !(args.to as unknown[] | undefined)?.length) throw new ToolError('give draftId, or to and body')
      const addresses = (list: unknown) => ((list as Address[] | null) ?? []).map((a) => a.email)
      let envelope: { to: string[]; cc: string[]; bcc: string[]; subject: string; from: string | null }
      if (composing) {
        const list = (k: string) => ((args[k] as string[] | undefined) ?? []).map((a) => parseAddress(a))
        envelope = {
          to: addresses(list('to')),
          cc: addresses(list('cc')),
          bcc: addresses(list('bcc')),
          subject: String(args.subject ?? ''),
          from: null,
        }
      } else {
        const r = await jmap.run(USING.mail, [
          [
            'Email/get',
            { ids: [args.draftId], properties: ['from', 'to', 'cc', 'bcc', 'subject', 'keywords', 'receivedAt'] },
            'd',
          ],
        ])
        const d = inWindow(jmap, get(r, 'd').list as Record<string, unknown>[])[0]
        if (!d || !(d.keywords as Record<string, boolean>).$draft)
          throw new ToolError(`no draft ${String(args.draftId)}`)
        envelope = {
          to: addresses(d.to),
          cc: addresses(d.cc),
          bcc: addresses(d.bcc),
          subject: String(d.subject ?? ''),
          from: addresses(d.from)[0]?.toLowerCase() ?? null,
        }
      }
      const everyone = [...envelope.to, ...envelope.cc, ...envelope.bcc]
      if (ctx.canElicit && opts.confirmSend) {
        if (ctx.input === null)
          return {
            kind: 'input',
            requests: {
              confirm: {
                method: 'elicitation/create',
                params: {
                  mode: 'form',
                  message: `Send this email?\nTo: ${everyone.join(', ')}\nSubject: ${envelope.subject}`,
                  requestedSchema: {
                    type: 'object',
                    properties: {
                      send: { type: 'boolean', title: 'Send', description: 'Send it now', default: false },
                    },
                    required: ['send'],
                  },
                },
              },
            },
            // the requestState binds the arguments, so the retry sends exactly what the user confirmed
            state: null,
          }
        const answer = ctx.input.responses.confirm as { action?: string; content?: { send?: unknown } } | undefined
        if (answer?.action !== 'accept' || answer.content?.send !== true)
          throw new ToolError('the user did not confirm sending; nothing was sent')
      }
      const draft = composing ? await draftObject(jmap, args) : null
      let identityId = draft?.identity.id
      if (!draft) {
        const r = await jmap.run(USING.submission, [['Identity/get', {}, 'i']])
        const identities = get(r, 'i').list as { id: string; email: string }[]
        identityId = (identities.find((i) => i.email.toLowerCase() === envelope.from) ?? identities[0])?.id
      }
      const drafts = await resolveMailbox(jmap, 'drafts')
      const sent = await resolveMailbox(jmap, 'sent')
      const r = await jmap.run(USING.submission, [
        ...(draft ? [['Email/set', { create: { d: draft.email } }, 'e'] as const] : []),
        [
          'EmailSubmission/set',
          {
            create: { s: { identityId, emailId: draft ? '#d' : args.draftId } },
            onSuccessUpdateEmail: {
              '#s': { [`mailboxIds/${drafts}`]: null, [`mailboxIds/${sent}`]: true, 'keywords/$draft': null },
            },
          },
          's',
        ],
      ])
      const s = get(r, 's')
      const created = (s.created as Record<string, { id: string }> | undefined)?.s
      if (!created) throw new ToolError(`not sent: ${setErrors(s)}`)
      const emailId = draft ? (get(r, 'e').created as { d: { id: string } }).d.id : args.draftId
      return complete({ submissionId: created.id, emailId, recipients: everyone })
    },
  }

  const accountList: Tool = {
    name: 'mail_list_accounts',
    title: 'List accounts',
    description:
      'Your own account and the shared or delegated accounts in your session (mail, calendars, contacts). Pass an id as `account` to the mail, calendar and contacts tools.',
    scope: 'mail:read',
    annotations: read,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(_args, ctx) {
      const jmap = jmapFor(backend, ctx)
      const session = await backend.session(jmap.principal, ctx.signal)
      const has = (caps: Readonly<Record<string, unknown>>, name: string) => `urn:ietf:params:jmap:${name}` in caps
      return complete({
        accounts: Object.entries(session.accounts).map(([id, a]) => ({
          account: id,
          name: a.name,
          own: a.isPersonal,
          readOnly: a.isReadOnly,
          mail: has(a.accountCapabilities, 'mail'),
          send: has(a.accountCapabilities, 'submission'),
          calendars: has(a.accountCapabilities, 'calendars'),
          contacts: has(a.accountCapabilities, 'contacts'),
        })),
      })
    },
  }

  return [accountList, ...withAccount([search, getEmail, getThread, listMailboxes, saveDraft, update, trash, send])]
}

async function patchEmails(jmap: Jmap, emailIds: readonly string[], patch: Record<string, unknown>) {
  // outside the window an email is as unknown as a made-up id
  const shown =
    jmap.since === null
      ? new Set(emailIds)
      : new Set(
          inWindow(jmap, await jmap.get(USING.mail, 'Email/get', emailIds, { properties: ['receivedAt'] })).map((e) =>
            String(e.id),
          ),
        )
  const hidden = emailIds.filter((id) => !shown.has(id))
  const update = Object.fromEntries(emailIds.filter((id) => shown.has(id)).map((id) => [id, patch]))
  const u = Object.keys(update).length ? get(await jmap.run(USING.mail, [['Email/set', { update }, 'u']]), 'u') : {}
  return {
    updated: Object.keys((u.updated as object) ?? {}),
    notUpdated: {
      ...Object.fromEntries(
        Object.entries((u.notUpdated as Record<string, { type: string }>) ?? {}).map(([id, e]) => [id, e.type]),
      ),
      ...Object.fromEntries(hidden.map((id) => [id, 'notFound'])),
    },
  }
}
