import { currentLocale, formatList } from 'haraka/i18n'
import { compose } from '../compose.i18n.ts'
import {
  type CleanHtml,
  type Draft,
  type DraftAttachment,
  draftEmail,
  formatAddresses,
  invalidAddresses,
  isDraftEmpty,
  recipients,
  richDraft,
  signatureBlock,
  signatureHtml,
  signatureText,
  swapBcc,
  swapTail,
} from '../compose.ts'
import { JmapError } from '../jmap/client.ts'
import type { Email, GetResponse, Id, Identity, SetError, SetResponse } from '../jmap/types.ts'
import { holdUntil, scheduleProblem, sendTime } from '../schedule.ts'
import { errorText, type MailModel, maxDelayedSend } from './mail.ts'
import { Store } from './store.ts'

export interface Timers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

interface ImportResponse {
  readonly created?: Readonly<Record<string, { readonly id: Id } | null>>
  readonly notCreated?: Readonly<Record<string, SetError>>
}

export type ComposeStatus = 'editing' | 'scheduled' | 'sending' | 'sent' | 'closed'

export interface ComposeState {
  readonly draft: Draft
  /** The saved draft Email; each save replaces it, since an Email is immutable (RFC 8621 §4). */
  readonly savedId: Id | null
  readonly status: ComposeStatus
  readonly dirty: boolean
  readonly saving: boolean
  readonly uploads: number
  readonly error: string | null
  /** When a scheduled send goes out (ms since epoch); the undo window. */
  readonly sendAt: number | null
}

export interface ComposeOptions {
  readonly savedId?: Id | null
  readonly autosaveMs?: number
  /** The undo-send window; 0 sends at once. */
  readonly undoSendMs?: number
  /** False when the owner of the send shows its outcome itself; a message the server could not file is raised anyway. */
  readonly announceSent?: boolean
  readonly timers?: Timers
  readonly now?: () => number
  /**
   * Turns the saved message into the one to send (S/MIME signing and encryption) when the draft asks for it; it
   * gets the bytes the server built from the draft.
   */
  readonly seal?: (raw: Uint8Array, draft: Draft, identity: Identity) => Promise<Uint8Array>
  /** Sanitises identity HTML signatures; without it rich text carries the plain signature only. */
  readonly cleanHtml?: CleanHtml
}

/**
 * One compose window: autosaved drafts, attachments, send with an undo window. A server that can hold mail
 * (`maxDelayedSend`) keeps the message until the window ends and cancels it on undo; otherwise the window is held in
 * the client, after saving, so closing the tab leaves the draft in Drafts and nothing is sent.
 */
export class ComposeController {
  readonly store: Store<ComposeState>
  readonly #model: MailModel
  readonly #timers: Timers
  readonly #autosaveMs: number
  readonly #undoSendMs: number
  readonly #announceSent: boolean
  readonly #now: () => number
  readonly #seal: ComposeOptions['seal']
  readonly #cleanHtml: CleanHtml | undefined
  #autosave: unknown
  #sendTimer: unknown
  /** The server-held submission while its undo window is open. */
  #held: Id | null = null
  /** Why the implicit move of the last submission into Sent failed (RFC 8621 §7.5): the server's own words. */
  #notFiled: string | null = null
  #saving: Promise<void> | undefined

  constructor(model: MailModel, draft: Draft, opts: ComposeOptions = {}) {
    this.#model = model
    this.#timers = opts.timers ?? realTimers
    this.#autosaveMs = opts.autosaveMs ?? 2000
    this.#undoSendMs = opts.undoSendMs ?? 10_000
    this.#announceSent = opts.announceSent ?? true
    this.#now = opts.now ?? Date.now
    this.#seal = opts.seal
    this.#cleanHtml = opts.cleanHtml
    const identityId = draft.identityId ?? model.state.identities[0]?.id ?? null
    this.store = new Store<ComposeState>({
      draft: { ...draft, identityId },
      savedId: opts.savedId ?? null,
      status: 'editing',
      dirty: false,
      saving: false,
      uploads: 0,
      error: null,
      sendAt: null,
    })
  }

  get state(): ComposeState {
    return this.store.get()
  }

  identity(): Identity | undefined {
    return this.#model.state.identities.find((i) => i.id === this.state.draft.identityId)
  }

  update(patch: Partial<Draft>): void {
    if (this.state.status !== 'editing') return
    const old = this.identity()
    let next = { ...this.state.draft, ...patch }
    // Switching identity swaps the signature when the old one is still unedited at the end of the body, and its Bcc.
    if (patch.identityId !== undefined && patch.identityId !== old?.id) {
      const to = this.#model.state.identities.find((i) => i.id === patch.identityId)
      const clean = this.#cleanHtml
      const rich = next.html !== undefined && next.html !== null
      next = {
        ...next,
        bcc: swapBcc(next.bcc, old, to),
        body: rich
          ? swapTail(next.body, signatureText(old, clean), signatureText(to, clean))
          : swapTail(next.body, signatureBlock(old), signatureBlock(to)),
        ...(rich ? { html: swapTail(next.html ?? '', signatureHtml(old, clean), signatureHtml(to, clean)) } : {}),
      }
    }
    this.store.set({ draft: next, dirty: true, error: null })
    this.#scheduleSave()
  }

  /** Switches between plain and rich text; rich text carries the identity's HTML signature in place of its plain one. */
  setRich(rich: boolean): void {
    this.update(rich ? richDraft(this.state.draft, this.identity(), this.#cleanHtml) : { html: null })
  }

  #scheduleSave(): void {
    this.#timers.clear(this.#autosave)
    this.#autosave = this.#timers.set(() => {
      this.save().catch(() => {})
    }, this.#autosaveMs)
  }

  /**
   * Saves the draft as it is now. Saves queue behind each other, so when this resolves the current draft is on the
   * server (a save already running started from older content).
   */
  async save(): Promise<void> {
    this.#timers.clear(this.#autosave)
    const prior = this.#saving
    const run = (async () => {
      await prior?.catch(() => {})
      await this.#save()
    })()
    this.#saving = run
    try {
      await run
    } finally {
      if (this.#saving === run) this.#saving = undefined
    }
  }

  async #save(): Promise<void> {
    const { draft, savedId } = this.state
    this.store.set({ saving: true, dirty: false })
    try {
      const drafts = await this.#model.roleMailbox('drafts')
      const res = await this.#model.client.call<SetResponse<Email>>('Email/set', {
        create: { draft: draftEmail(draft, this.identity(), drafts.id) },
      })
      const created = res.created?.draft
      if (created === undefined || created === null) {
        const err = res.notCreated?.draft
        throw new JmapError(err?.type ?? 'serverFail', err?.description ?? compose.t('error.draft-not-saved'))
      }
      this.store.set({ savedId: created.id, saving: false })
      // only once the new copy exists: in one /set the destroy would go ahead even when the create fails (RFC 8620 §5.3)
      if (savedId !== null) await this.#model.client.call('Email/set', { destroy: [savedId] }).catch(() => {})
    } catch (err) {
      this.store.set({ saving: false, dirty: true, error: errorText(err) })
      throw err
    }
  }

  async attach(file: Blob, name: string): Promise<void> {
    this.store.set((s) => ({ uploads: s.uploads + 1, error: null }))
    try {
      const up = await this.#model.client.upload(file)
      const att: DraftAttachment = {
        blobId: up.blobId,
        type: up.type,
        name,
        size: up.size,
      }
      this.store.set((s) => ({ uploads: s.uploads - 1 }))
      this.update({ attachments: [...this.state.draft.attachments, att] })
    } catch (err) {
      this.store.set((s) => ({
        uploads: s.uploads - 1,
        error: compose.t('attach.failed', { name, reason: errorText(err) }),
      }))
    }
  }

  removeAttachment(blobId: Id): void {
    this.update({ attachments: this.state.draft.attachments.filter((a) => a.blobId !== blobId) })
  }

  /** Why the draft cannot be sent, or `null`. */
  problem(): string | null {
    const d = this.state.draft
    if (this.identity() === undefined) return compose.t('problem.no-identity')
    if (recipients(d).length === 0) return compose.t('problem.no-recipient')
    const bad = [...invalidAddresses(d.to), ...invalidAddresses(d.cc), ...invalidAddresses(d.bcc)]
    if (bad.length)
      return compose.t('problem.bad-address', { count: bad.length, list: formatList(currentLocale(), bad) })
    if (this.state.uploads > 0) return compose.t('problem.uploading')
    return null
  }

  /** Saves, then sends after the undo window. Returns false when the draft cannot be sent. */
  async send(): Promise<boolean> {
    const problem = this.problem()
    if (problem !== null) {
      this.store.set({ error: problem })
      return false
    }
    try {
      await this.save()
    } catch {
      return false
    }
    if (!(await this.#sealSaved())) return false
    if (this.#undoSendMs === 0) return this.#submit()
    const holdSeconds = this.#serverHold()
    if (holdSeconds > 0) return this.#submit({ HOLDFOR: String(holdSeconds) })
    this.store.set({ status: 'scheduled', sendAt: this.#now() + this.#undoSendMs })
    this.#sendTimer = this.#timers.set(() => {
      this.#submit().catch(() => {})
    }, this.#undoSendMs)
    return true
  }

  /**
   * Seconds to hold the submission on the server (RFC 8621 §7 `maxDelayedSend`, RFC 4865 HOLDFOR), or 0 when the
   * server cannot hold mail and the undo window stays in the client.
   */
  #serverHold(): number {
    const max = maxDelayedSend(this.#model)
    return max > 0 ? Math.min(max, Math.ceil(this.#undoSendMs / 1000)) : 0
  }

  /**
   * Send later: saves, then submits with `HOLDUNTIL` (RFC 4865 FUTURERELEASE). The server holds it; the Scheduled
   * view lists and cancels held submissions. Returns false with `error` set when it cannot be scheduled.
   */
  async sendLater(at: number): Promise<boolean> {
    const problem = this.problem() ?? scheduleProblem(at, this.#now(), maxDelayedSend(this.#model))
    if (problem !== null) {
      this.store.set({ error: problem })
      return false
    }
    try {
      await this.save()
    } catch {
      return false
    }
    if (!(await this.#sealSaved())) return false
    return this.#submit({ HOLDUNTIL: holdUntil(at) }, at)
  }

  /**
   * When the draft asks for S/MIME, replaces the saved draft with the sealed message, imported into Drafts as a
   * draft, so the submission and the undo paths treat it like any saved draft. False with `error` set on failure.
   */
  async #sealSaved(): Promise<boolean> {
    const { draft, savedId } = this.state
    if (this.#seal === undefined || savedId === null || !(draft.smime?.sign || draft.smime?.encrypt)) return true
    const client = this.#model.client
    // not 'editing': an edit now would autosave a plain draft over the sealed one
    this.store.set({ status: 'sending' })
    try {
      const got = await client.call<GetResponse<Email>>('Email/get', { ids: [savedId], properties: ['blobId'] })
      const blobId = got.list[0]?.blobId
      if (blobId === undefined) throw new JmapError('notFound', compose.t('error.draft-gone'))
      const raw = new Uint8Array(await (await client.download(blobId, 'draft.eml', 'message/rfc822')).arrayBuffer())
      const sealed = await this.#seal(raw, draft, this.identity() as Identity)
      const up = await client.upload(new Blob([sealed as Uint8Array<ArrayBuffer>], { type: 'message/rfc822' }))
      const drafts = (await this.#model.roleMailbox('drafts')).id
      const res = await client.call<ImportResponse>('Email/import', {
        emails: {
          sealed: { blobId: up.blobId, mailboxIds: { [drafts]: true }, keywords: { $draft: true, $seen: true } },
        },
      })
      const created = res.created?.sealed
      if (created === undefined || created === null) {
        const err = res.notCreated?.sealed
        throw new JmapError(err?.type ?? 'serverFail', err?.description ?? compose.t('error.sealed-not-saved'))
      }
      await client.call('Email/set', { destroy: [savedId] }).catch(() => {})
      this.store.set({ savedId: created.id, status: 'editing' })
      return true
    } catch (err) {
      this.store.set({ status: 'editing', error: errorText(err) })
      return false
    }
  }

  /** Cancels a scheduled send: in the client, or on the server while it still holds the message. */
  async undoSend(): Promise<void> {
    if (this.state.status !== 'scheduled') return
    this.#timers.clear(this.#sendTimer)
    const held = this.#held
    if (held === null) {
      this.store.set({ status: 'editing', sendAt: null })
      return
    }
    const drafts = this.#model.mailbox('drafts')?.id
    const sent = this.#model.mailbox('sent')?.id
    const back: Record<string, unknown> = { 'keywords/$draft': true }
    if (drafts !== undefined && sent !== undefined) {
      back[`mailboxIds/${sent}`] = null
      back[`mailboxIds/${drafts}`] = true
    }
    try {
      const res = await this.#model.client.call<SetResponse<unknown>>('EmailSubmission/set', {
        update: { [held]: { undoStatus: 'canceled' } },
      })
      const err = res.notUpdated?.[held]
      if (err !== undefined) throw new JmapError(err.type, err.description ?? err.type)
      this.#held = null
      await this.#model.client.call('Email/set', { update: { [this.state.savedId as Id]: back } })
      this.store.set({ status: 'editing', sendAt: null })
    } catch (err) {
      // cannotUnsend: it already left; the send stands.
      await this.#finish()
      if (err instanceof JmapError && err.type === 'cannotUnsend') this.#model.notify(compose.t('undo.late'))
      else this.#model.notify(errorText(err), true)
    }
  }

  /** The send is final: mark the original answered or forwarded, and close. */
  async #finish(): Promise<void> {
    this.#held = null
    const replyOf = this.state.draft.replyOf
    if (replyOf !== null)
      await this.#model.client
        .call('Email/set', { update: { [replyOf.emailId]: { [`keywords/${replyOf.keyword}`]: true } } })
        .catch(() => {})
    this.store.set({ status: 'sent', sendAt: null })
    if (this.#announceSent || this.#notFiled !== null)
      this.#announce(compose.t('message.sent'), (reason) => compose.t('message.sent.unfiled', { reason }))
  }

  /** `done`, or an error that says why when the sent message is not in Sent. */
  #announce(done: string, unfiled: (reason: string) => string): void {
    const reason = this.#notFiled
    this.#notFiled = null
    if (reason === null) this.#model.notify(done)
    else this.#model.notify(unfiled(reason), true)
  }

  /** `hold`: FUTURERELEASE parameters; `later`: a scheduled send, final for this window once accepted. */
  async #submit(hold: Readonly<Record<string, string>> | null = null, later?: number): Promise<boolean> {
    const { draft, savedId } = this.state
    const identity = this.identity() as Identity
    this.store.set({ status: 'sending', sendAt: null })
    try {
      const drafts = (await this.#model.roleMailbox('drafts')).id
      const sent = (await this.#model.roleMailbox('sent')).id
      const [submitted, filed] = await this.#model.client.callAll('EmailSubmission/set', {
        create: {
          send: {
            identityId: submissionIdentity(identity, this.#model.state.identities),
            emailId: savedId,
            envelope: {
              mailFrom: {
                email: identity.email,
                parameters: hold,
              },
              rcptTo: recipients(draft).map((email) => ({ email, parameters: null })),
            },
          },
        },
        onSuccessUpdateEmail: {
          '#send': { 'keywords/$draft': null, [`mailboxIds/${drafts}`]: null, [`mailboxIds/${sent}`]: true },
        },
      })
      const res = submitted?.[1] as SetResponse<{ id: Id; sendAt?: string; undoStatus?: string }>
      const err = res.notCreated?.send
      if (err !== undefined)
        throw new JmapError(err.type, err.description ?? compose.t('error.not-sent', { type: err.type }))
      const notFiled = (filed?.[1] as SetResponse<unknown> | undefined)?.notUpdated?.[savedId as Id]
      this.#notFiled = notFiled === undefined ? null : (notFiled.description ?? notFiled.type)
      const created = res.created?.send
      if (later !== undefined) {
        this.store.set({ status: 'sent', sendAt: null })
        const when = sendTime(later)
        this.#announce(compose.t('message.scheduled', { when }), (reason) =>
          compose.t('message.scheduled.unfiled', { when, reason }),
        )
        return true
      }
      if (hold !== null && created?.undoStatus === 'pending') {
        const sendAt = created.sendAt === undefined ? this.#now() + this.#undoSendMs : Date.parse(created.sendAt)
        this.#held = created.id
        this.store.set({ status: 'scheduled', sendAt })
        this.#sendTimer = this.#timers.set(
          () => {
            this.#finish().catch(() => {})
          },
          Math.max(0, sendAt - this.#now()),
        )
        return true
      }
      await this.#finish()
      return true
    } catch (err) {
      this.store.set({ status: 'editing', error: errorText(err) })
      return false
    }
  }

  /** Destroys the saved draft and closes. */
  async discard(): Promise<void> {
    this.#timers.clear(this.#autosave)
    this.#timers.clear(this.#sendTimer)
    await this.#saving?.catch(() => {})
    const id = this.state.savedId
    this.store.set({ status: 'closed' })
    if (id !== null) await this.#model.client.call('Email/set', { destroy: [id] }).catch(() => {})
  }

  /** Closes, saving unsaved changes first unless the draft is empty. */
  async close(): Promise<void> {
    if (this.state.status === 'scheduled' || this.state.status === 'sending') return
    this.#timers.clear(this.#autosave)
    const { draft, dirty, status } = this.state
    const identity = this.identity()
    const untouched = draft.html == null ? signatureBlock(identity) : signatureText(identity, this.#cleanHtml)
    if (status === 'editing' && dirty && !isDraftEmpty(draft, untouched, formatAddresses(identity?.bcc)))
      await this.save().catch(() => {})
    this.store.set({ status: 'closed' })
  }
}

/**
 * Mail from another account's address is submitted in the user's own account with one of its own identities: the
 * server checks the From address against the send right and adds Sender for on-behalf.
 */
export function submissionIdentity(identity: Identity, all: readonly Identity[]): Id {
  if (identity.accountId === undefined) return identity.id
  return all.find((i) => i.accountId === undefined)?.id ?? identity.id
}
