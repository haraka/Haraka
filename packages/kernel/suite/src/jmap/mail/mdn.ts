import { randomBytes } from 'node:crypto'
import type { BlobId, MessageId } from 'haraka/core'
import { type JmapBodyPart, messageIndexer } from '@haraka/message-index'
import { submissionRight, uidsOf } from '#store'
import { type Args, isObject, optStrList, str } from '../args.ts'
import { blobBytes } from '../blob.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { invalidProperties, MethodError, SetError } from '../errors.ts'
import { CAP } from '../protocol.ts'
import type { AccountResolver } from '../standard.ts'
import { decodeTransfer, jmapParts, mimePart, readAll } from './body.ts'
import { encodeText, fold, formatAddress, rfc5322Date } from './compose.ts'
import { indexes, keywordsObject } from './email.ts'
import { asAddresses, asMessageIds, asText } from './headers.ts'
import { maySendAs, usableIn } from './identity.ts'
import { enqueueMessage, isMailbox, type SubmissionOptions } from './submission.ts'

const ACTION = ['manual-action', 'automatic-action']
const SENDING = ['mdn-sent-manually', 'mdn-sent-automatically']
const TYPES = ['deleted', 'dispatched', 'displayed', 'processed']
const MDN_PROPERTIES = [
  'forEmailId',
  'subject',
  'textBody',
  'includeOriginalMessage',
  'reportingUA',
  'disposition',
  'mdnGateway',
  'originalRecipient',
  'finalRecipient',
  'originalMessageId',
  'error',
  'extensionFields',
]
const SERVER_SET = ['mdnGateway', 'originalRecipient', 'originalMessageId', 'error']

const CRLF = '\r\n'
const header = (part: JmapBodyPart, name: string) =>
  part.headers.findLast((h) => h.name.toLowerCase() === name)?.value ?? null

/** RFC 8098 §3.2 fields of a message/disposition-notification body, unfolded; names lower-cased. */
export function reportFields(text: string): [string, string][] {
  const out: [string, string][] = []
  for (const line of text.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon > 0) out.push([line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()])
  }
  return out
}

/** RFC 9007 MDN/send and MDN/parse. */
export function mdnMethods(resolve: AccountResolver, opts: SubmissionOptions): [string, MethodSpec][] {
  async function send(args: Args, ctx: MethodContext) {
    const account = await resolve(ctx, str(args, 'accountId')).catch((err) => {
      throw err instanceof MethodError && err.type === 'accountNotFound'
        ? new MethodError('invalidArguments', err.message)
        : err
    })
    await account.view.sync(ctx.signal)
    const identity = (await account.live('Identity', ctx.signal)).get(ctx.resolveId(str(args, 'identityId')))
    if (!identity) throw new MethodError('invalidArguments', 'no such identity')
    // an identity outlives the right it was made with (a revoked send right, a removed address): checked per send
    const fromAllowed = usableIn(
      account,
      await submissionRight(
        opts.shared.sharing,
        await opts.shared.actor(ctx),
        ctx.principal.emails,
        identity.email as string,
        ctx.signal,
      ),
    )
    if (!isObject(args.send) || !Object.values(args.send).every(isObject))
      throw new MethodError('invalidArguments', 'send must map creation ids to MDN objects')
    const toSend = args.send as Record<string, Record<string, unknown>>
    const onUpdate = isObject(args.onSuccessUpdateEmail)
      ? (args.onSuccessUpdateEmail as Record<string, Record<string, unknown>>)
      : {}
    // RFC 9007 §2.1: the server MUST reject an MDN/send that does not set $mdnsent
    for (const cid of Object.keys(toSend)) {
      const patch = onUpdate[`#${cid}`]
      const sets =
        patch && (patch['keywords/$mdnsent'] === true || (isObject(patch.keywords) && patch.keywords.$mdnsent === true))
      if (!sets) throw new MethodError('invalidArguments', `onSuccessUpdateEmail must set $mdnsent for #${cid}`)
    }
    const queue = opts.queue()
    const sent: Record<string, Record<string, unknown>> = {}
    const notSent: Record<string, unknown> = {}
    const emailOf = new Map<string, MessageId>()
    for (const [cid, mdn] of Object.entries(toSend)) {
      try {
        const bad = Object.keys(mdn).filter((p) => !MDN_PROPERTIES.includes(p) || SERVER_SET.includes(p))
        const d = mdn.disposition as Record<string, string> | undefined
        if (
          !isObject(d) ||
          !ACTION.includes(d.actionMode as string) ||
          !SENDING.includes(d.sendingMode as string) ||
          !TYPES.includes(d.type as string)
        )
          bad.push('disposition')
        for (const p of ['subject', 'textBody', 'reportingUA', 'finalRecipient'])
          if (
            mdn[p] !== undefined &&
            mdn[p] !== null &&
            (typeof mdn[p] !== 'string' || (/[\r\n]/.test(mdn[p] as string) && p !== 'textBody'))
          )
            bad.push(p)
        if (mdn.includeOriginalMessage !== undefined && typeof mdn.includeOriginalMessage !== 'boolean')
          bad.push('includeOriginalMessage')
        const ext = mdn.extensionFields ?? {}
        if (
          !isObject(ext) ||
          !Object.entries(ext).every(
            ([k, v]) => /^[A-Za-z0-9-]+$/.test(k) && typeof v === 'string' && !/[\r\n]/.test(v),
          )
        )
          bad.push('extensionFields')
        if (typeof mdn.forEmailId !== 'string') bad.push('forEmailId')
        if (bad.length) throw invalidProperties([...new Set(bad)])
        const rec = account.view.emails.get(ctx.resolveId(mdn.forEmailId as string) as MessageId)
        if (!rec) throw new SetError('notFound', 'no such email')
        if (keywordsObject(account, rec).$mdnsent)
          throw new SetError('mdnAlreadySent', '$mdnsent keyword is already present')
        const index = (await indexes(account, [rec], ctx)).get(rec.id) as NonNullable<
          Awaited<ReturnType<typeof indexes>> extends Map<unknown, infer V> ? V : never
        >
        const root = index.jmap.bodyStructure
        const dnt = header(root, 'disposition-notification-to')
        const to = dnt === null ? undefined : asAddresses(dnt)[0]
        if (!to) throw new SetError('notFound', 'the email asks for no MDN (Disposition-Notification-To)')
        // the sender wrote this address and it becomes an SMTP RCPT line, which needs a domain to route by
        if (!isMailbox(to.email) || !to.email.includes('@'))
          throw new SetError('invalidRecipients', 'Disposition-Notification-To is not one mailbox', {
            invalidRecipients: [to.email],
          })
        const finalRecipient = (mdn.finalRecipient as string | undefined) ?? `rfc822; ${identity.email as string}`
        const finalAddress = finalRecipient.replace(/^rfc822;\s*/i, '')
        if (!maySendAs(account, finalAddress)) throw new SetError('forbiddenFrom', `cannot report as ${finalAddress}`)
        if (!fromAllowed) throw new SetError('forbiddenFrom', `cannot send as ${identity.email as string}`)
        if (!queue) throw new SetError('forbidden', 'no outbound queue is configured')
        const originalMessageId = asMessageIds(header(root, 'message-id') ?? '')?.[0]
        const origRcpt = header(root, 'original-recipient')
        const originalSubject = asText(header(root, 'subject') ?? '')
        const subject = (mdn.subject as string | undefined) ?? `Read: ${originalSubject}`
        const textBody =
          (mdn.textBody as string | undefined) ??
          `This is a receipt for the mail you sent to ${finalAddress}${originalSubject ? ` with subject "${originalSubject}"` : ''}.${CRLF}It shows only that the message was ${d?.type as string} on the recipient's computer.`
        const disposition = `${d?.actionMode as string}/${d?.sendingMode as string}; ${d?.type as string}`
        const boundary = `=_${randomBytes(12).toString('hex')}`
        const report = [
          ...(mdn.reportingUA ? [`Reporting-UA: ${mdn.reportingUA as string}`] : []),
          ...(origRcpt ? [`Original-Recipient: ${origRcpt.trim()}`] : []),
          `Final-Recipient: ${finalRecipient}`,
          ...(originalMessageId ? [`Original-Message-ID: <${originalMessageId}>`] : []),
          `Disposition: ${disposition}`,
          ...Object.entries(ext as Record<string, string>).map(([k, v]) => `${k}: ${v}`),
        ]
        const original = mdn.includeOriginalMessage
          ? await readAll(await account.store.openPart({ blob: rec.blobId, start: 0, end: rec.size }, ctx.signal))
          : null
        const head = [
          fold(`From: ${formatAddress({ name: (identity.name as string) || null, email: identity.email as string })}`),
          `To: ${formatAddress(to)}`,
          fold(`Subject: ${encodeText(subject)}`),
          `Date: ${rfc5322Date('sentAt', new Date(account.now()).toISOString().replace(/\.\d+Z$/, 'Z'))}`,
          `Message-ID: <${randomBytes(12).toString('hex')}@${(identity.email as string).split('@')[1] ?? 'localhost'}>`,
          ...(originalMessageId ? [`In-Reply-To: <${originalMessageId}>`, `References: <${originalMessageId}>`] : []),
          ...(d?.actionMode === 'automatic-action' ? ['Auto-Submitted: auto-replied'] : []),
          'MIME-Version: 1.0',
          `Content-Type: multipart/report; report-type=disposition-notification; boundary="${boundary}"`,
          '',
          `--${boundary}`,
          'Content-Type: text/plain; charset=utf-8',
          'Content-Transfer-Encoding: 8bit',
          '',
          textBody.replace(/\r?\n/g, CRLF),
          `--${boundary}`,
          'Content-Type: message/disposition-notification',
          '',
          ...report,
          '',
          ...(original ? [`--${boundary}`, 'Content-Type: message/rfc822', '', ''] : []),
        ].join(CRLF)
        const bytes = Buffer.concat([
          Buffer.from(head),
          ...(original ? [original, Buffer.from(CRLF)] : []),
          Buffer.from(`--${boundary}--${CRLF}`),
        ])
        // RFC 8098 §2.1: an MDN goes out with a null return path
        await enqueueMessage(
          queue,
          opts.route,
          account,
          { mailFrom: { email: '', parameters: null }, rcptTo: [{ email: to.email, parameters: null }] },
          new Uint8Array(bytes),
          { mdnFor: rec.id },
          ctx,
          { keys: opts.dkimKeys?.() },
        )
        emailOf.set(cid, rec.id)
        sent[cid] = {
          ...(mdn.subject === undefined ? { subject } : {}),
          ...(mdn.textBody === undefined ? { textBody } : {}),
          ...(mdn.includeOriginalMessage === undefined ? { includeOriginalMessage: false } : {}),
          ...(mdn.reportingUA === undefined ? { reportingUA: null } : {}),
          ...(mdn.extensionFields === undefined ? { extensionFields: null } : {}),
          mdnGateway: null,
          originalRecipient: origRcpt?.trim() ?? null,
          finalRecipient,
          originalMessageId: originalMessageId ? `<${originalMessageId}>` : null,
          error: null,
        }
      } catch (err) {
        if (!(err instanceof SetError)) throw err
        notSent[cid] = err.toJSON()
      }
    }
    const update = Object.fromEntries(
      [...emailOf].map(([cid, id]) => [id, onUpdate[`#${cid}`] as Record<string, unknown>]),
    )
    if (Object.keys(update).length) await ctx.invoke('Email/set', { accountId: account.id, update })
    return {
      accountId: account.id,
      sent: Object.keys(sent).length ? sent : null,
      notSent: Object.keys(notSent).length ? notSent : null,
    }
  }

  async function parse(args: Args, ctx: MethodContext) {
    const account = await resolve(ctx, str(args, 'accountId')).catch((err) => {
      throw err instanceof MethodError && err.type === 'accountNotFound'
        ? new MethodError('invalidArguments', err.message)
        : err
    })
    await account.view.sync(ctx.signal)
    const blobIds = [...new Set(optStrList(args, 'blobIds') ?? [])]
    if (blobIds.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
    const parsed: Record<string, unknown> = {}
    const notParsable: string[] = []
    const notFound: string[] = []
    for (const raw of blobIds) {
      const id = ctx.resolveId(raw)
      const bytes = await blobBytes(account, id, ctx)
      if (!bytes) {
        notFound.push(raw)
        continue
      }
      const builder = messageIndexer.builder()
      builder.push(bytes)
      const index = builder.end({ blob: id as BlobId, internalDate: account.now() })
      const parts = jmapParts(index.jmap.bodyStructure)
      const read = (p: JmapBodyPart) => {
        const m = mimePart(index.root, p.partId as string)
        return m
          ? Buffer.from(decodeTransfer(bytes.subarray(m.body.start, m.body.end), m.transferEncoding)).toString('utf8')
          : ''
      }
      const reportPart = [...parts.values()].find((p) => p.type === 'message/disposition-notification')
      const fields = reportPart ? reportFields(read(reportPart)) : []
      const get = (name: string) => fields.find(([n]) => n === name)?.[1] ?? null
      const disp = /^\s*([\w-]+)\/([\w-]+)\s*;\s*([\w-]+)/.exec(get('disposition') ?? '')
      if (!disp) {
        notParsable.push(raw)
        continue
      }
      const text = [...parts.values()].find((p) => p.type === 'text/plain')
      const originalMessageId = get('original-message-id')
      let forEmailId: string | null = null
      const mid = asMessageIds(originalMessageId ?? '')?.[0]
      if (mid) {
        const hits = new Set<string>()
        for (const { mailbox, uids } of await account.store.searchAccount(
          null,
          { key: 'header', name: 'message-id', value: mid },
          ctx.signal,
        ))
          for (const uid of uidsOf(uids)) {
            const e = account.view.byCopy.get(`${mailbox}\u0000${uid}`)
            if (e) hits.add(e)
          }
        if (hits.size === 1) forEmailId = [...hits][0] as string
      }
      const known = new Set([
        'reporting-ua',
        'mdn-gateway',
        'original-recipient',
        'final-recipient',
        'original-message-id',
        'disposition',
        'error',
      ])
      const extension = Object.fromEntries(fields.filter(([n]) => !known.has(n)))
      const errors = fields.filter(([n]) => n === 'error').map(([, v]) => v)
      parsed[raw] = {
        forEmailId,
        subject:
          header(index.jmap.bodyStructure, 'subject') === null
            ? null
            : asText(header(index.jmap.bodyStructure, 'subject') as string),
        textBody: text ? read(text) : null,
        includeOriginalMessage: [...parts.values()].some(
          (p) => p.type === 'message/rfc822' || p.type === 'message/global',
        ),
        reportingUA: get('reporting-ua'),
        disposition: {
          actionMode: (disp[1] as string).toLowerCase(),
          sendingMode: (disp[2] as string).toLowerCase(),
          type: (disp[3] as string).toLowerCase(),
        },
        mdnGateway: get('mdn-gateway'),
        originalRecipient: get('original-recipient'),
        finalRecipient: get('final-recipient'),
        originalMessageId,
        error: errors.length ? errors : null,
        extensionFields: Object.keys(extension).length ? extension : null,
      }
    }
    return {
      accountId: account.id,
      parsed: Object.keys(parsed).length ? parsed : null,
      notParsable: notParsable.length ? notParsable : null,
      notFound: notFound.length ? notFound : null,
    }
  }

  return [
    ['MDN/send', { capability: CAP.mdn, handler: send }],
    ['MDN/parse', { capability: CAP.mdn, handler: parse }],
  ]
}
