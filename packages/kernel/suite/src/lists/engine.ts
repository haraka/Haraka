import { randomBytes } from 'node:crypto'
import type {
  Cancellable,
  EnhancedStatus,
  JsonValue,
  ListBounces,
  Logger,
  PrincipalId,
  QueueId,
  SessionId,
  TraceId,
  TransactionId,
} from 'haraka/core'
import type { DirectoryBackend, Principal } from '#auth'
import { type ListDelivery, type MailingLists, type RecipientOutcome, toAddress } from '#deliver'
import { authservId } from 'haraka/mailauth'
import { loadCatalogs, type Locale, negotiate } from 'haraka/i18n'
import { fromAligned, type QueueItem, SENDER_AUTH_NOTE } from 'haraka/queue'
import { resinfos } from '#dav/scheduling/auth-results'
import { messageIds } from '@haraka/message-index'
import { encodeText } from '../jmap/mail/compose.ts'
import { archiveSegment, archiveUrl } from './archive-url.ts'
import { hardBounce } from './bounce.ts'
import type { RequestLimiter } from './limits.ts'
import type { ListArchive } from './list-archive.ts'
import { ListMessage, mailbox, noticeMail, phrase, prefixSubject } from './message.ts'
import { listNotices } from './notices.i18n.ts'
import type { ListSettings } from './settings.ts'
import type { ConfirmAction, HeldMessage, ListStore } from './store.ts'
import { listMac, macMatches } from './tokens.ts'

/** One message the list sends: to a single recipient, so each member's copy has its own bounce address. */
export interface ListMail {
  readonly mailFrom: string
  readonly to: string
  readonly bytes: Uint8Array
  readonly notes: Readonly<Record<string, JsonValue>>
  /** The post's queue item (trace id, tenant, origin); null for the list's own notices. */
  readonly item: QueueItem | null
}

/** `ArcSealer.changed` of haraka/mailauth. */
export type ListSeal = (input: {
  readonly item: QueueItem
  readonly received: ReadableStream<Uint8Array>
  readonly signal?: Cancellable
}) => Promise<((body: ReadableStream<Uint8Array>) => Promise<string | null>) | null>

export interface ListEngineOptions {
  readonly store: ListStore
  readonly directory: Pick<DirectoryBackend, 'principal' | 'resolveAddress'>
  /** The HMAC secret of VERP, unsubscribe and moderation tokens. */
  readonly secret: string
  /** The HTTPS origin of the one-click unsubscribe and confirmation pages, e.g. `https://mail.example.com`. */
  readonly url: string
  /** The RFC 5233 subaddress separator command addresses use (`team+subscribe@`). Default `+`. */
  readonly separator?: string
  readonly send: (mail: ListMail, signal?: Cancellable) => Promise<QueueId>
  /** The DMARC policy of an author's domain; without it every author from another domain is rewritten. */
  readonly dmarc?: (domain: string, signal?: Cancellable) => Promise<'none' | 'quarantine' | 'reject' | null>
  /** DKIM-Signature fields for a copy From the list's domain ('' when it has no key). */
  readonly sign?: (bytes: Uint8Array, domain: string, signal?: Cancellable) => Promise<string>
  readonly seal?: ListSeal
  /** Keeps posts while a list's `archive` is on. */
  readonly archive?: Pick<ListArchive, 'append'>
  /** For what no queue item carries (web confirmations, approvals): the process logger, with its scope. */
  readonly log: Logger
  /** Hard bounces within `bounceWindowMs` that disable a member. Default 3 in 30 days. */
  readonly bounceLimit?: number
  readonly bounceWindowMs?: number
  /** How long a confirmation token lives (default 7 days), and how often one is sent per address (default 1 h). */
  readonly confirmTtlMs?: number
  readonly confirmCooldownMs?: number
  /**
   * The authserv-id of the MTA in front (it delivers here over LMTP, or relays): on mail it handed on without this
   * server checking SPF or DKIM, its topmost Authentication-Results vouches for a poster's From.
   */
  readonly trustedAuthservId?: string
  /** This server's authserv-id: its own field sits on top of the front MTA's. */
  readonly ownAuthservId?: string
  /** Posts a list holds at most; more are refused. Default 1000. */
  readonly maxHeld?: number
  /** How long a post waits for a moderator before it is dropped. Default 14 days. */
  readonly heldTtlMs?: number
  /** The language of a mail domain, for a list whose own `language` is empty. */
  readonly domainLanguage?: (domain: string, signal?: Cancellable) => Promise<string | null>
  /** `i18n.ini [main] language`, read at each notice. */
  readonly serverLanguage?: () => string
  /** Bounds the `+subscribe`, `+unsubscribe` and `+help` replies; without it only the per-address cooldown holds. */
  readonly limiter?: RequestLimiter
  /** Bounds the posts held for a stranger, which mail the moderators; its own counters, apart from `limiter`. */
  readonly heldLimiter?: RequestLimiter
  readonly now?: () => number
}

/** What a list's notice is about; kept in the queue note of the message (`notes.list.notice`). */
export type ListNoticeKind = 'confirm-subscribe' | 'confirm-unsubscribe' | 'help' | 'held'

export interface ListEngine extends MailingLists, ListBounces {
  /** Sends a held post to the list; false when it is gone (decided already). */
  approve(list: PrincipalId, id: string, signal?: Cancellable): Promise<boolean>
  reject(list: PrincipalId, id: string, signal?: Cancellable): Promise<boolean>
  /** Mails `address` a confirmation request; false when the list is closed to it or one went out lately. */
  request(list: PrincipalId, address: string, action: ConfirmAction, signal?: Cancellable): Promise<boolean>
  /** Spends a confirmation token and applies it. */
  confirm(
    token: string,
    signal?: Cancellable,
  ): Promise<{ readonly list: PrincipalId; readonly address: string; readonly action: ConfirmAction } | null>
  /** The list and language of a pending confirmation, without spending the token; null for an unknown or expired one. */
  peek(token: string, signal?: Cancellable): Promise<{ readonly list: PrincipalId; readonly language: string } | null>
  /** RFC 8058 one-click: unsubscribes `address` when `mac` is the one its copies carried. */
  unsubscribe(list: PrincipalId, address: string, mac: string, signal?: Cancellable): Promise<boolean>
  /** One of `addresses` gets the list's posts, or owns or moderates it: who reads a members-only archive. */
  member(list: PrincipalId, addresses: readonly string[], signal?: Cancellable): Promise<boolean>
}

const DAY = 86_400_000
const COMMAND_MAX = 256 * 1024

const isRecord = (v: JsonValue | undefined): v is { readonly [key: string]: JsonValue } =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** Rows of `label value` with the values in one column; the label's width differs by language. */
const aligned = (rows: readonly (readonly [label: string, value: string])[]): string[] => {
  const width = rows.reduce((widest, [label]) => Math.max(widest, label.length), 0) + 1
  return rows.map(([label, value]) => `${label.padEnd(width)}${value}`)
}

const discarded = (reason: string): RecipientOutcome => ({ outcome: 'discarded', reason })

const rejected = (code: number, enhanced: EnhancedStatus, text: string): RecipientOutcome => ({
  outcome: 'rejected',
  reply: { code, enhanced, lines: [text] },
  dsn: { action: 'failed', status: enhanced, diagnostic: { type: 'smtp', code, text } },
})

async function readAll(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.byteLength
    if (size > max) {
      await body.cancel().catch(() => undefined)
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes)
      c.close()
    },
  })

/**
 * An automatic message (RFC 3834 §2): never answered, never posted. A post may carry `Precedence: list` (another
 * list's member posting on); a command may not.
 */
function automatic(msg: ListMessage, post = false): boolean {
  const auto = msg.get('Auto-Submitted')?.toLowerCase()
  if (auto && !auto.startsWith('no')) return true
  return (post ? /^(bulk|junk)$/i : /^(bulk|junk|list)$/i).test(msg.get('Precedence') ?? '')
}

/** The de facto `X-No-Archive: yes` of an author who wants the post kept out of archives. */
const archived = (msg: ListMessage) => msg.get('X-No-Archive')?.toLowerCase() !== 'yes'

export function createListEngine(o: ListEngineOptions): ListEngine {
  const sep = o.separator ?? '+'
  const now = o.now ?? Date.now
  const bounceLimits = { limit: o.bounceLimit ?? 3, windowMs: o.bounceWindowMs ?? 30 * DAY }
  const confirmTtl = o.confirmTtlMs ?? 7 * DAY
  const cooldown = o.confirmCooldownMs ?? 3_600_000
  const maxHeld = o.maxHeld ?? 1000
  const heldTtl = o.heldTtlMs ?? 14 * DAY
  let url = o.url
  while (url.endsWith('/')) url = url.slice(0, -1)

  const parts = (list: Principal) => {
    const primary = (list.emails[0] ?? list.name).toLowerCase()
    const at = primary.lastIndexOf('@')
    return { primary, local: primary.slice(0, at), domain: primary.slice(at + 1) }
  }
  const command = (list: Principal, detail: string) => {
    const { local, domain } = parts(list)
    return `${local}${sep}${detail}@${domain}`
  }
  const title = (list: Principal) => list.displayName || parts(list).local
  // RFC 2919 §2: the list-id is a dot-atom under a domain the list's owner controls
  const listId = (list: Principal) => {
    const { local, domain } = parts(list)
    return `${local.replace(/[^a-z0-9-]/g, '-')}.${domain}`
  }
  const memberMac = (purpose: string, list: Principal, member: string) => listMac(o.secret, purpose, list.id, member)

  /** The members who get posts: the directory's members and active subscribers, less those who left or bounce. */
  async function roster(list: Principal, members: readonly string[] | null, signal?: Cancellable) {
    let fromDirectory = members
    if (fromDirectory === null) {
      const r = await o.directory.resolveAddress(parts(list).primary, signal)
      fromDirectory = r.type === 'list' ? r.members : []
    }
    const out = new Set(fromDirectory.map((m) => m.toLowerCase()))
    for (const row of await o.store.subscribers(list.id, signal)) {
      if (row.status === 'active') out.add(row.address)
      else out.delete(row.address)
    }
    out.delete(parts(list).primary)
    return [...out]
  }

  /** The member whose copies carried `mac` in their VERP address (`+bounces-<mac>`). */
  const bounced = async (list: Principal, members: readonly string[] | null, mac: string, signal?: Cancellable) =>
    (await roster(list, members, signal)).find((m) => macMatches(o.secret, mac, 'bounce', list.id, m))

  async function principalOf(id: PrincipalId, signal?: Cancellable): Promise<Principal> {
    const p = await o.directory.principal(id, signal)
    if (!p) throw new Error(`list ${id} is not in the directory`)
    return p
  }

  async function signed(bytes: Uint8Array, domain: string, signal?: Cancellable): Promise<Uint8Array> {
    const dkim = o.sign ? await o.sign(bytes, domain, signal) : ''
    return dkim ? Buffer.concat([Buffer.from(dkim), bytes]) : bytes
  }

  /** The list's own language, else its domain's, else the server's; its catalog loaded, so `t` is ready to use. */
  async function voice(list: Principal, s: ListSettings, signal?: Cancellable) {
    const wanted = negotiate({
      override: s.language,
      domainDefault: (await o.domainLanguage?.(parts(list).domain, signal)) ?? null,
      serverDefault: o.serverLanguage?.() ?? null,
    })
    await loadCatalogs(wanted, [listNotices.name])
    return { locale: wanted, t: listNotices.in(wanted).t }
  }

  async function notice(
    list: Principal,
    to: string,
    kind: ListNoticeKind,
    content: { readonly subject: string; readonly text: string; readonly locale: Locale },
    extra: { readonly replyTo?: string; readonly auto?: 'auto-replied' | 'auto-generated' } = {},
    signal?: Cancellable,
  ): Promise<void> {
    const { domain } = parts(list)
    const bytes = noticeMail({
      title: title(list),
      from: command(list, 'owner'),
      listId: listId(list),
      domain,
      to,
      subject: content.subject,
      text: content.text,
      language: content.locale,
      now: now(),
      auto: extra.auto ?? 'auto-replied',
      ...(extra.replyTo && { replyTo: extra.replyTo }),
    })
    await o.send(
      {
        mailFrom: command(list, 'bounces'),
        to,
        bytes: await signed(bytes, domain, signal),
        notes: { list: { id: list.id, notice: kind } },
        item: null,
      },
      signal,
    )
  }

  /** The post as every member gets it, less the per-member List-Unsubscribe. */
  async function rewrite(list: Principal, s: ListSettings, raw: Uint8Array, signal?: Cancellable) {
    const { primary, domain } = parts(list)
    const msg = new ListMessage(raw)
    const author = mailbox(msg.get('From'))
    msg.remove(
      'List-Id',
      'List-Post',
      'List-Help',
      'List-Subscribe',
      'List-Unsubscribe',
      'List-Unsubscribe-Post',
      'List-Owner',
      'List-Archive',
      'Precedence',
      'Return-Path',
      'X-Loop',
    )
    let rewritten = false
    if (author && author.address.slice(author.address.lastIndexOf('@') + 1) !== domain) {
      const authorDomain = author.address.slice(author.address.lastIndexOf('@') + 1)
      const policy = o.dmarc
        ? await o.dmarc(authorDomain, signal).catch((err: Error) => {
            // unknown policy: rewrite, as a reject policy would have the copies refused
            o.log.info(`DMARC policy of ${authorDomain} unknown (${err.message}): From rewritten`)
            return 'reject' as const
          })
        : 'reject'
      rewritten = policy === 'quarantine' || policy === 'reject'
    }
    const originalFrom = msg.get('From')
    const say = async () => (await voice(list, s, signal)).t
    if (rewritten && author) {
      const via = (await say())('post.via', { name: author.name || author.address, list: title(list) })
      msg.set('From', `${phrase(via)} <${primary}>`)
      msg.set('X-Original-From', originalFrom as string)
    }
    if (s.replyTo === 'list') msg.set('Reply-To', rewritten ? `<${primary}>, ${originalFrom}` : `<${primary}>`)
    else if (rewritten) msg.set('Reply-To', originalFrom as string)
    const subject = prefixSubject(msg.get('Subject'), s.subjectPrefix)
    if (subject !== undefined) msg.set('Subject', subject)
    msg.add('List-Id', `${phrase(s.description || title(list))} <${listId(list)}>`)
    // an RFC 5322 comment is ASCII: a translated word is an encoded word (RFC 2047 §5)
    const word = s.post === 'moderated' ? encodeText((await say())('post.moderated')) : ''
    const moderated = word && ` (${word})`
    msg.add('List-Post', `<mailto:${primary}>${moderated}`)
    msg.add('List-Help', `<mailto:${command(list, 'help')}?subject=help>`)
    if (s.subscription === 'open')
      msg.add(
        'List-Subscribe',
        `<mailto:${command(list, 'subscribe')}?subject=subscribe>,\r\n <${url}/lists/subscribe?l=${encodeURIComponent(primary)}>`,
      )
    msg.add('List-Owner', `<mailto:${command(list, 'owner')}>`)
    const web = s.archive && s.archiveAccess !== 'off'
    if (s.archive) msg.add('List-Archive', web ? `<${archiveUrl(url, primary)}>` : `<${url}/webmail/>`)
    if (web && archived(msg)) {
      // RFC 5064: the permalink is keyed by Message-ID, so a post without one gets one here
      let id = messageIds(msg.get('Message-ID') ?? '')[0]
      if (!id) {
        id = `<${randomBytes(12).toString('hex')}@${domain}>`
        msg.add('Message-ID', id)
      }
      msg.add('Archived-At', `<${archiveUrl(url, primary, `msg/${archiveSegment(id.slice(1, -1))}`)}>`)
    }
    msg.add('Precedence', 'list')
    msg.add('X-Loop', primary)
    return msg
  }

  async function distribute(
    list: Principal,
    s: ListSettings,
    raw: Uint8Array,
    item: QueueItem,
    members: readonly string[] | null,
    log: Logger,
    signal?: Cancellable,
  ): Promise<QueueId[]> {
    const { domain } = parts(list)
    const msg = await rewrite(list, s, raw, signal)
    const seal = o.seal ? await o.seal({ item, received: streamOf(raw), signal }) : null
    const ids: QueueId[] = []
    const out = async (to: string, mailFrom: string, top: string) => {
      const bytes = await signed(msg.bytes(top), domain, signal)
      const arc = seal ? await seal(streamOf(bytes)) : null
      ids.push(
        await o.send(
          {
            mailFrom,
            to,
            bytes: arc ? Buffer.concat([Buffer.from(arc), bytes]) : bytes,
            notes: { list: { id: list.id, post: item.id } },
            item,
          },
          signal,
        ),
      )
    }
    const all = await roster(list, members, signal)
    for (const member of all) {
      const mac = memberMac('unsubscribe', list, member)
      const web = `${url}/lists/unsubscribe?l=${encodeURIComponent(list.id)}&a=${encodeURIComponent(member)}&t=${mac}`
      // RFC 8058 §3.1: the one-click URL and its POST marker, signed with the copy by DKIM
      const top = `List-Unsubscribe: <${web}>,\r\n <mailto:${command(list, `unsubscribe-${mac}`)}>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n`
      await out(member, command(list, `bounces-${memberMac('bounce', list, member)}`), top)
    }
    let kept = false
    if (s.archive && o.archive && archived(msg)) {
      // the members' copies are queued: a failure here must not have the post retried and sent twice
      kept = await o.archive.append(list, msg.bytes(''), signal).then(
        () => true,
        (err: Error) => {
          log.error(`${parts(list).primary}: post not archived: ${err.message}`)
          return false
        },
      )
    }
    log.info(`${parts(list).primary}: post sent to ${all.length} members${kept ? ' and the archive' : ''}`)
    return ids
  }

  async function hold(
    d: ListDelivery,
    s: ListSettings,
    raw: Uint8Array,
    author: string,
    msg: ListMessage,
    vouched: boolean,
    signal?: Cancellable,
  ): Promise<RecipientOutcome> {
    // a hold mails every moderator: only a stranger's flood counts against the request limits
    const answerable =
      d.item.origin.auth !== null ||
      (vouched &&
        (s.owners.includes(author) ||
          s.moderators.includes(author) ||
          (await roster(d.list, d.members, signal)).includes(author)))
    if (
      !answerable &&
      o.heldLimiter &&
      !(await o.heldLimiter.admit({ ip: d.item.origin.remoteIp, address: author }, signal, d.log))
    )
      return discarded('request limit')
    await o.store.expireHeld(d.list.id, now() - heldTtl, signal)
    if ((await o.store.heldIn(d.list.id, signal)) >= maxHeld) {
      d.log.warn(`${parts(d.list).primary}: moderation queue full, post from ${author} refused`)
      return {
        outcome: 'deferred',
        reply: { code: 452, enhanced: '4.3.1', lines: ['Moderation queue full, try again later'] },
      }
    }
    const subject = msg.get('Subject') ?? ''
    const held = await o.store.hold(
      {
        list: d.list.id,
        sender: author,
        senderName: mailbox(msg.get('From'))?.name ?? null,
        subject: subject.slice(0, 500),
        mailFrom: d.item.mailFrom.address,
        remoteIp: d.item.origin.remoteIp,
        bytes: raw,
      },
      signal,
    )
    const mac = listMac(o.secret, 'moderate', d.list.id, held.id)
    const approve = command(d.list, `approve-${held.id}-${mac}`)
    const reject = command(d.list, `reject-${held.id}-${mac}`)
    const { locale, t } = await voice(d.list, s, signal)
    const list = parts(d.list).primary
    const content = {
      locale,
      subject: t('held.subject', { list }),
      text: [
        t('held.intro', { list }),
        '',
        ...aligned([
          [t('held.label.from'), author],
          [t('held.label.subject'), subject],
          [t('held.label.size'), t('held.size', { count: raw.byteLength })],
        ]),
        '',
        t('held.approve'),
        t('held.reject', { address: reject }),
        t('held.admin'),
      ].join('\n'),
    }
    for (const to of new Set([...s.owners, ...s.moderators]))
      await notice(d.list, to, 'held', content, { replyTo: approve, auto: 'auto-generated' }, signal)
    d.log.info(`${parts(d.list).primary}: post from ${author} held for moderation as ${held.id}`)
    return discarded('held for moderation')
  }

  /** True when `author` is aligned with this delivery's SPF or DKIM pass, or is an address of the sending login. */
  async function authentic(item: QueueItem, msg: ListMessage, author: string, signal?: Cancellable): Promise<boolean> {
    if (await fromAligned(item, author)) return true
    const front = upstream(item, msg)
    if (front && (await fromAligned(front, author))) return true
    if (item.origin.auth === null) return false
    const login = await o.directory.principal(item.origin.auth.principal, signal)
    return login?.emails.some((e) => e.toLowerCase() === author) ?? false
  }

  /**
   * The checks of the MTA in front, as this server would have recorded them, from its Authentication-Results right below
   * this server's own (RFC 8601 §5: a sender may add fields below it, never above). Null unless the item came from it
   * unchecked: any other client could write a field with that authserv-id itself.
   */
  function upstream(item: QueueItem, msg: ListMessage): Pick<QueueItem, 'notes' | 'mailFrom'> | null {
    const note = item.notes[SENDER_AUTH_NOTE]
    const trusted = o.trustedAuthservId?.toLowerCase()
    if (!trusted || !isRecord(note) || note.by !== 'relay') return null
    if ((note.spf ?? null) !== null || (Array.isArray(note.dkim) && note.dkim.length > 0)) return null
    // RFC 8601 §5: between the front MTA's field and the top there is only this server's own
    const own = o.ownAuthservId?.toLowerCase()
    const fields = msg.all('Authentication-Results')
    let at = 0
    while (own !== trusted && at < fields.length && authservId(fields[at] as string) === own) at++
    const field = fields[at]
    if (field === undefined || authservId(field) !== trusted) return null
    let spf: string | null = null
    let envelope = ''
    const vouched: string[] = []
    for (const r of resinfos(field)) {
      if (r.result !== 'pass') continue
      if (r.method === 'spf') {
        spf = 'pass'
        envelope = r.props.get('smtp.mailfrom') ?? ''
      } else if (r.method === 'dkim') vouched.push(r.props.get('header.d') ?? '')
      else if (r.method === 'dmarc') vouched.push(r.props.get('header.from') ?? '')
    }
    return {
      notes: { [SENDER_AUTH_NOTE]: { verified: true, by: 'relay', spf, dkim: vouched } },
      // smtp.mailfrom may be the domain alone (RFC 8601 §2.7.2)
      mailFrom: toAddress(envelope.includes('@') ? envelope : `@${envelope}`),
    }
  }

  async function post(d: ListDelivery, s: ListSettings, signal?: Cancellable): Promise<RecipientOutcome> {
    const label = parts(d.list).primary
    if (d.item.mailFrom.isNull() || d.item.mailFrom.address === '') return discarded('bounce sent to the list address')
    if (d.size > s.maxSize) return rejected(552, '5.3.4', `Message too big for ${label} (${s.maxSize} bytes)`)
    const raw = await readAll(await d.body(), s.maxSize)
    if (raw === null) return rejected(552, '5.3.4', `Message too big for ${label} (${s.maxSize} bytes)`)
    const msg = new ListMessage(raw)
    // our own copy coming back (a member forwarding to the list, a misconfigured alias): never resend it
    if (msg.get('X-Loop')?.toLowerCase().includes(label) || msg.get('List-Id')?.includes(`<${listId(d.list)}>`)) {
      d.log.info(`${label}: own post came back, dropped`)
      return discarded('list loop')
    }
    if (automatic(msg, true)) return discarded('automatic message to the list')
    const author = mailbox(msg.get('From'))?.address ?? d.item.mailFrom.address.toLowerCase()
    // an unauthenticated From is anyone's to write: it earns a member's or moderator's rights only when vouched for
    const known = s.post !== 'anyone' && (await authentic(d.item, msg, author, signal))
    const allowed =
      s.post === 'anyone' ||
      (known && (s.owners.includes(author) || s.moderators.includes(author))) ||
      (known && s.post === 'members' && (await roster(d.list, d.members, signal)).includes(author))
    if (!allowed) return hold(d, s, raw, author, msg, known, signal)
    return { outcome: 'forwarded', queueIds: await distribute(d.list, s, raw, d.item, d.members, d.log, signal) }
  }

  async function request(
    list: Principal,
    s: ListSettings,
    address: string,
    action: ConfirmAction,
    signal?: Cancellable,
  ): Promise<boolean> {
    if (action === 'subscribe' && s.subscription === 'closed') return false
    const member = (await roster(list, null, signal)).includes(address)
    if ((action === 'subscribe') === member) return false
    await o.store.expireConfirmations(list.id, now() - confirmTtl, signal)
    const token = await o.store.confirmation(list.id, address, action, cooldown, signal)
    if (token === null) return false
    const { primary } = parts(list)
    const { locale, t } = await voice(list, s, signal)
    await notice(
      list,
      address,
      action === 'subscribe' ? 'confirm-subscribe' : 'confirm-unsubscribe',
      {
        locale,
        subject: t(`confirm.subject.${action}`, { list: primary }),
        text: [
          t(`confirm.ask.${action}`, { address, list: primary }),
          '',
          t('confirm.how'),
          `${url}/lists/confirm?t=${token}`,
          '',
          t('confirm.ignore'),
        ].join('\n'),
      },
      { replyTo: command(list, `confirm-${token}`) },
      signal,
    )
    return true
  }

  async function apply(
    found: { readonly list: PrincipalId; readonly address: string; readonly action: ConfirmAction },
    signal?: Cancellable,
  ) {
    await o.store.setStatus(found.list, found.address, found.action === 'subscribe' ? 'active' : 'unsubscribed', signal)
    o.log.info(`${found.address}: ${found.action} ${found.list} confirmed`)
  }

  async function command_(
    d: ListDelivery,
    s: ListSettings,
    detail: string,
    signal?: Cancellable,
  ): Promise<RecipientOutcome | undefined> {
    const label = parts(d.list).primary
    if (d.size > COMMAND_MAX) return discarded('command message too big')
    const raw = (await readAll(await d.body(), COMMAND_MAX)) as Uint8Array
    const msg = new ListMessage(raw)
    const sender = mailbox(msg.get('From'))?.address ?? d.item.mailFrom.address.toLowerCase()
    const [verb, ...rest] = detail.split('-')
    const arg = rest.join('-')
    if (verb === 'bounces') {
      if (!arg) return discarded('bounce of a list notice')
      const member = await bounced(d.list, d.members, arg, signal)
      if (!member) return discarded('bounce for no member')
      if (!hardBounce(msg, raw)) return discarded('not a hard bounce')
      const now_ = await o.store.bounce(d.list.id, member, bounceLimits, signal)
      if (now_.status === 'disabled') d.log.warn(`${label}: ${member} disabled after ${now_.bounces} hard bounces`)
      else d.log.info(`${label}: hard bounce ${now_.bounces} of ${member}`)
      return discarded('bounce processed')
    }
    // RFC 3834 §2: an automatic message is never answered (a vacation reply to a confirmation request, a bounce)
    if (d.item.mailFrom.isNull() || d.item.mailFrom.address === '' || automatic(msg))
      return discarded('automatic message to a list command address')
    // these reply to the sender, which anyone can forge: the victim's address from the attacker's IP
    const replies = verb === 'help' || verb === 'subscribe' || (verb === 'unsubscribe' && !arg)
    if (
      replies &&
      o.limiter &&
      !(await o.limiter.admit({ ip: d.item.origin.remoteIp, address: sender }, signal, d.log))
    )
      return discarded('request limit')
    switch (verb) {
      case 'subscribe':
      case 'unsubscribe':
        if (verb === 'unsubscribe' && arg) {
          const member = (await roster(d.list, d.members, signal)).find((m) =>
            macMatches(o.secret, arg, 'unsubscribe', d.list.id, m),
          )
          if (member) await o.store.setStatus(d.list.id, member, 'unsubscribed', signal)
          d.log.info(`${label}: ${member ?? 'unknown member'} unsubscribed by mail`)
          return discarded('unsubscribed')
        }
        await request(d.list, s, sender, verb, signal)
        return discarded(`${verb} requested`)
      case 'confirm': {
        const found = await o.store.confirm(arg, confirmTtl, signal)
        if (!found || found.list !== d.list.id) return discarded('unknown confirmation')
        await apply(found, signal)
        return discarded('confirmed')
      }
      case 'approve':
      case 'reject': {
        const [id = '', mac = ''] = arg.split('-')
        const mayDecide = s.owners.includes(sender) || s.moderators.includes(sender)
        if (!mayDecide || !macMatches(o.secret, mac, 'moderate', d.list.id, id)) {
          d.log.warn(`${label}: ${verb} of ${id} by ${sender} refused`)
          return discarded('not a moderator')
        }
        if (verb === 'approve') await approve(d.list.id, id, signal)
        else await o.store.takeHeld(d.list.id, id, signal)
        d.log.info(`${label}: held post ${id} ${verb}ed by ${sender}`)
        return discarded(`${verb}d`)
      }
      case 'owner': {
        if (msg.get('X-Loop')?.toLowerCase().includes(command(d.list, 'owner'))) return discarded('list loop')
        if (!s.owners.length) return discarded('the list has no owner')
        const queueIds: QueueId[] = []
        for (const to of s.owners) {
          queueIds.push(
            await o.send(
              {
                mailFrom: command(d.list, 'bounces'),
                to,
                bytes: Buffer.concat([Buffer.from(`X-Loop: ${command(d.list, 'owner')}\r\n`), raw]),
                notes: { list: { id: d.list.id, owner: d.item.id } },
                item: d.item,
              },
              signal,
            ),
          )
        }
        return { outcome: 'forwarded', queueIds }
      }
      case 'help': {
        const { locale, t } = await voice(d.list, s, signal)
        const heading = title(d.list)
        await notice(
          d.list,
          sender,
          'help',
          {
            locale,
            subject: t('help.subject', { list: label }),
            text: [
              s.description ? t('help.heading', { title: heading, description: s.description }) : heading,
              '',
              ...aligned([
                [t('help.label.post'), label],
                ...(s.subscription === 'open'
                  ? [[t('help.label.subscribe'), command(d.list, 'subscribe')] as const]
                  : []),
                [t('help.label.unsubscribe'), command(d.list, 'unsubscribe')],
                [t('help.label.owner'), command(d.list, 'owner')],
              ]),
            ].join('\n'),
          },
          {},
          signal,
        )
        return discarded('help sent')
      }
    }
    return undefined
  }

  async function approve(list: PrincipalId, id: string, signal?: Cancellable): Promise<boolean> {
    const held = await o.store.takeHeld(list, id, signal)
    if (!held) return false
    const p = await principalOf(list, signal)
    const s = (await o.store.settings(list, signal)) as ListSettings
    await distribute(p, s, held.bytes, heldItem(held), null, o.log, signal)
    return true
  }

  return {
    async has(list, signal) {
      return (await o.store.settings(list, signal)) !== null
    },

    async receive(d, signal) {
      const s = await o.store.settings(d.list.id, signal)
      if (!s) return discarded('not a mailing list')
      const detail = d.detail?.toLowerCase() ?? null
      if (detail !== null) {
        const done = await command_(d, s, detail, signal)
        if (done) return done
      }
      return post(d, s, signal)
    },

    approve,

    async reject(list, id, signal) {
      return (await o.store.takeHeld(list, id, signal)) !== null
    },

    async request(list, address, action, signal) {
      const s = await o.store.settings(list, signal)
      if (!s) return false
      return request(await principalOf(list, signal), s, address.toLowerCase(), action, signal)
    },

    async confirm(token, signal) {
      const found = await o.store.confirm(token, confirmTtl, signal)
      if (found) await apply(found, signal)
      return found
    },

    async peek(token, signal) {
      const found = await o.store.pendingConfirmation(token, confirmTtl, signal)
      if (!found) return null
      return { list: found.list, language: (await o.store.settings(found.list, signal))?.language ?? '' }
    },

    async unsubscribe(list, address, mac, signal) {
      const a = address.toLowerCase()
      if (!macMatches(o.secret, mac, 'unsubscribe', list, a)) return false
      if (!(await o.store.settings(list, signal))) return false
      await o.store.setStatus(list, a, 'unsubscribed', signal)
      o.log.info(`${a}: unsubscribed from ${list} (one-click)`)
      return true
    },

    async bounceTarget(address, signal) {
      const r = await o.directory.resolveAddress(address, signal)
      if (r.type !== 'list' || !r.detail?.startsWith('bounces-')) return null
      const member = await bounced(r.list, r.members, r.detail.slice('bounces-'.length), signal)
      return member === undefined ? null : { tenant: r.list.tenant, address: member }
    },

    async member(list, addresses, signal) {
      const s = await o.store.settings(list, signal)
      if (!s) return false
      const wanted = addresses.map((a) => a.toLowerCase())
      if (wanted.some((a) => s.owners.includes(a) || s.moderators.includes(a))) return true
      const all = await roster(await principalOf(list, signal), null, signal)
      return wanted.some((a) => all.includes(a))
    },
  }

  /** A held post's queue item when it is approved: its envelope sender and arrival IP, for the ARC checks. */
  function heldItem(held: HeldMessage): QueueItem {
    const id = randomBytes(6).toString('hex')
    return {
      id: `list-${id}` as QueueItem['id'],
      traceId: randomBytes(8).toString('hex') as TraceId,
      tenant: null,
      destination: { class: 'local', domain: 'store', transport: 'store', relay: null },
      mailFrom: toAddress(held.mailFrom),
      mailParams: {},
      rcpts: [],
      notes: { list: { id: held.list, approved: held.id } },
      origin: {
        session: null as SessionId | null,
        txn: null as TransactionId | null,
        remoteIp: held.remoteIp,
        auth: null,
      },
      size: held.bytes.byteLength,
      queuedAt: held.receivedAt,
      nextAttemptAt: now(),
      attempts: 0,
      tlsPolicy: null,
      tlsAttempts: [],
      dsn: {},
      priority: 0,
    }
  }
}
