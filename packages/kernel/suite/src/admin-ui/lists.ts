import { ApiError, type ApiClient } from './api.ts'
import type { ServerApi } from './server-api.ts'

const seg = encodeURIComponent

/** `haraka-suite/lists` settings of a list principal (`PUT /api/v1/lists/:id` takes any subset). */
export interface MailingListSettings {
  readonly list: string
  readonly post: 'members' | 'anyone' | 'moderated'
  readonly replyTo: 'list' | 'sender'
  readonly subjectPrefix: string
  readonly maxSize: number
  readonly owners: readonly string[]
  readonly moderators: readonly string[]
  readonly subscription: 'open' | 'closed'
  /** Keep each post in the list's own mailbox. */
  readonly archive: boolean
  /** The web archive at `/lists/<address>/archive/`; unless off, members also read it in their mail clients. */
  readonly archiveAccess: 'public' | 'members' | 'off'
  readonly description: string
}

/** A mailing list as `GET /api/v1/lists` lists every one: its settings, and the posts held for moderation. */
export interface MailingListSummary extends MailingListSettings {
  readonly address: string | null
  readonly name: string
  /** Posts held for moderation. */
  readonly held: number
}

export interface ListSubscriber {
  readonly address: string
  readonly status: 'active' | 'unsubscribed' | 'disabled'
  readonly bounces: number
  readonly lastBounceAt: number | null
}

export interface HeldPost {
  readonly id: string
  readonly sender: string
  /** The author's display name; null for a post held before it was kept, or without one. */
  readonly senderName: string | null
  /** RFC 2047 decoded. */
  readonly subject: string
  readonly size: number
  readonly receivedAt: number
}

export interface HeldAttachment {
  readonly name: string | null
  readonly type: string
  /** Decoded size in bytes. */
  readonly size: number
}

/** A held post opened to read: its headers, text and attachments; `text` is null when the message could not be read. */
export interface HeldPostView extends HeldPost {
  readonly from: string
  readonly to: string
  /** The Date header as written. */
  readonly date: string
  readonly text: string | null
  /** The text was cut at the server's bound. */
  readonly truncated: boolean
  readonly attachments: readonly HeldAttachment[]
}

export interface MailingList {
  readonly settings: MailingListSettings
  /** `/lists/<address>/`, while the archive is public; else null. */
  readonly homepage: string | null
  /** The directory members' addresses. */
  readonly members: readonly string[]
  readonly subscribers: readonly ListSubscriber[]
  readonly held: readonly HeldPost[]
}

/** The settings form's fields (all strings) → the API body; addresses one per line or comma. */
export function settingsFromForm(f: Readonly<Record<string, string>>): Partial<MailingListSettings> {
  const addresses = (v: string | undefined) =>
    (v ?? '')
      .split(/[\s,]+/)
      .map((a) => a.trim())
      .filter(Boolean)
  return {
    post: f.post as MailingListSettings['post'],
    replyTo: f.replyTo as MailingListSettings['replyTo'],
    subscription: f.subscription as MailingListSettings['subscription'],
    subjectPrefix: f.subjectPrefix ?? '',
    description: f.description ?? '',
    maxSize: Math.round(Number(f.maxSizeMb ?? '10') * 1024 * 1024),
    owners: addresses(f.owners),
    moderators: addresses(f.moderators),
    archive: f.archive === 'on',
    archiveAccess: f.archiveAccess as MailingListSettings['archiveAccess'],
  }
}

/**
 * `/api/v1/lists/*` (the `lists` service): operators only. A 404 for the list means it is not a mailing list yet, or
 * that the service does not run (`running`).
 */
export class ListsApi {
  readonly #api: ApiClient
  readonly #server: ServerApi
  constructor(api: ApiClient, server: ServerApi) {
    this.#api = api
    this.#server = server
  }

  /**
   * The posts held on each list that has any, by list id, in one request: the Groups page's counts. Null without the
   * `lists` service.
   */
  heldCounts = async (): Promise<Map<string, number> | null> => {
    try {
      const { items } = await this.#api.get<{ items: readonly MailingListSummary[] }>('/lists')
      return new Map(items.filter((i) => i.held > 0).map((i) => [i.list, i.held]))
    } catch (err) {
      if (err instanceof ApiError && err.status === 404 && !(await this.running())) return null
      throw err
    }
  }
  /** Without the service nothing serves `/api/v1/lists`; its health check (`name: 'lists'`) shows it runs. */
  running = async (): Promise<boolean> => (await this.#server.readyz()).checks.some((c) => c.name === 'lists')

  list = (id: string): Promise<MailingList> => this.#api.get(`/lists/${seg(id)}`)
  /** Makes a list principal a mailing list on the first call. */
  put = (id: string, settings: Partial<MailingListSettings>): Promise<MailingListSettings> =>
    this.#api.put(`/lists/${seg(id)}`, settings)
  /** Back to a plain distribution list: subscribers and held posts are dropped. */
  remove = (id: string): Promise<void> => this.#api.delete(`/lists/${seg(id)}`)
  setSubscriber = (id: string, address: string, status: ListSubscriber['status']): Promise<void> =>
    this.#api.put(`/lists/${seg(id)}/subscribers/${seg(address)}`, { status })
  removeSubscriber = (id: string, address: string): Promise<void> =>
    this.#api.delete(`/lists/${seg(id)}/subscribers/${seg(address)}`)
  held = (id: string, held: string): Promise<HeldPostView> => this.#api.get(`/lists/${seg(id)}/held/${seg(held)}`)
  decide = (id: string, held: string, action: 'approve' | 'reject'): Promise<void> =>
    this.#api.post(`/lists/${seg(id)}/held/${seg(held)}/${action}`)
}
