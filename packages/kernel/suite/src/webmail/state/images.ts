import { JmapError, type JmapClient } from '../jmap/client.ts'
import {
  CAPABILITY,
  type EmailAddress,
  type GetResponse,
  type Id,
  type QueryResponse,
  type SetResponse,
  type StateChange,
} from '../jmap/types.ts'
import { type Appearance, knownChoices } from '../appearance.ts'
import { isLabels, type LabelDef } from '../labels.ts'
import { DEFAULT_SETTINGS, type WebmailSettings } from '../remote-images.ts'
import { Store } from './store.ts'

/** How many candidates a "people I know" lookup reads: both queries match substrings, so each is checked exactly. */
const CANDIDATES = 25

/**
 * The user's webmail settings (JMAP `WebmailSettings`, kept with the account so every device shares them) and the
 * remote-image lookups: signing URLs for the server's proxy, and whether the user knows a sender.
 */
export class RemoteImagesModel {
  /** `loaded`: the server's settings have arrived, so the defaults in `settings` are not taken for the user's choice. */
  readonly store = new Store<{
    readonly settings: WebmailSettings
    readonly loaded: boolean
    /** The language the server gives this user until they choose one (their domain's, else the server's); `''` when it names none. */
    readonly defaultLanguage: string
  }>({ settings: DEFAULT_SETTINGS, loaded: false, defaultLanguage: '' })
  readonly #client: JmapClient
  readonly #sentMailbox: () => Id | null
  /** Per session: who the user knows changes rarely, and each answer costs two queries. */
  readonly #known = new Map<string, Promise<boolean>>()
  #state: string | null = null

  /** `client` is the user's own account's; `sentMailbox` names its Sent folder. */
  constructor(client: JmapClient, sentMailbox: () => Id | null) {
    this.#client = client
    this.#sentMailbox = sentMailbox
  }

  get settings(): WebmailSettings {
    return this.store.get().settings
  }

  /** The server keeps the settings and proxies images; without it remote images never load. */
  get supported(): boolean {
    return this.#client.hasCapability(CAPABILITY.webmail)
  }

  async load(): Promise<void> {
    if (!this.supported) return
    const res = await this.#client.call<GetResponse<WebmailSettings>>('WebmailSettings/get', { ids: ['singleton'] })
    this.#state = res.state
    const { id: _, ...stored } = (res.list[0] ?? DEFAULT_SETTINGS) as WebmailSettings & { readonly id?: Id }
    // every property the server sent, so one this build does not know yet is not lost
    this.store.set({
      settings: {
        ...DEFAULT_SETTINGS,
        ...stored,
        appearance: knownChoices(stored.appearance),
        labels: isLabels(stored.labels) ? stored.labels : {},
      },
      loaded: true,
      defaultLanguage: this.#defaultLanguage(),
    })
  }

  #defaultLanguage(): string {
    const cap = this.#client.session.capabilities[CAPABILITY.webmail] as { defaultLanguage?: unknown } | undefined
    return typeof cap?.defaultLanguage === 'string' ? cap.defaultLanguage : ''
  }

  async save(patch: Partial<WebmailSettings>): Promise<void> {
    await this.#set(patch)
    this.store.set((s) => ({ settings: { ...s.settings, ...patch } }))
  }

  /**
   * Stores the given display preferences, one patch path each (`appearance/density`), so a key set on another device is
   * kept. The store takes them first: the screen already shows them, and a failed save leaves them there until the next load.
   */
  async saveAppearance(patch: Partial<Appearance>): Promise<void> {
    this.store.set((s) => ({ settings: { ...s.settings, appearance: { ...s.settings.appearance, ...patch } } }))
    await this.#set(Object.fromEntries(Object.entries(patch).map(([key, value]) => [`appearance/${key}`, value])))
  }

  /**
   * Stores one label, or removes it (`null`), at its own patch path so another device's edit of a different label is
   * kept. A refusal puts the server's labels back.
   */
  async saveLabel(slug: string, def: LabelDef | null): Promise<void> {
    const { [slug]: _, ...rest } = this.settings.labels
    this.store.set((s) => ({ settings: { ...s.settings, labels: def === null ? rest : { ...rest, [slug]: def } } }))
    try {
      await this.#set({ [`labels/${slug}`]: def })
    } catch (err) {
      await this.load().catch(() => {})
      throw err
    }
  }

  async #set(update: Readonly<Record<string, unknown>>): Promise<void> {
    const res = await this.#client.call<SetResponse<WebmailSettings>>('WebmailSettings/set', {
      update: { singleton: update },
    })
    const err = res.notUpdated?.singleton
    if (err !== undefined) throw new JmapError(err.type, err.description ?? err.type)
    this.#state = res.newState
  }

  allowSender(address: string): Promise<void> {
    const senders = this.settings.remoteImageSenders
    const a = address.toLowerCase()
    return senders.includes(a) ? Promise.resolve() : this.save({ remoteImageSenders: [...senders, a] })
  }

  removeSender(address: string): Promise<void> {
    return this.save({ remoteImageSenders: this.settings.remoteImageSenders.filter((s) => s !== address) })
  }

  /** The proxy path of each URL the server will fetch. */
  async sign(urls: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const res = await this.#client.call<{ urls: Readonly<Record<string, string | null>> }>('ImageProxy/sign', {
      urls,
    })
    return new Map(Object.entries(res.urls).filter((e): e is [string, string] => e[1] !== null))
  }

  /** Whether the address is in one of the user's address books (Autosaved, of everyone written to, included) or was written to. */
  known(address: string): Promise<boolean> {
    const a = address.toLowerCase()
    let p = this.#known.get(a)
    if (p === undefined) {
      p = this.#lookup(a)
      this.#known.set(a, p)
    }
    return p
  }

  async #lookup(address: string): Promise<boolean> {
    const b = this.#client.batch()
    const cards = this.#client.hasCapability(CAPABILITY.contacts)
      ? b.call<GetResponse<{ emails?: Readonly<Record<string, { address?: string }>> }>>('ContactCard/get', {
          '#ids': b
            .call<QueryResponse>('ContactCard/query', { filter: { email: address }, limit: CANDIDATES })
            .ref('/ids'),
          properties: ['emails'],
        })
      : null
    const sent = this.#sentMailbox()
    const mails =
      sent === null
        ? null
        : b.call<GetResponse<{ to?: EmailAddress[]; cc?: EmailAddress[]; bcc?: EmailAddress[] }>>('Email/get', {
            '#ids': b
              .call<QueryResponse>('Email/query', {
                filter: {
                  operator: 'AND',
                  conditions: [
                    { inMailbox: sent },
                    { operator: 'OR', conditions: [{ to: address }, { cc: address }, { bcc: address }] },
                  ],
                },
                limit: CANDIDATES,
              })
              .ref('/ids'),
            properties: ['to', 'cc', 'bcc'],
          })
    await b.send().catch(() => {})
    const same = (x: string | undefined) => x?.toLowerCase() === address
    const inCards = await cards?.result.then(
      (r) => r.list.some((c) => Object.values(c.emails ?? {}).some((e) => same(e.address))),
      () => false,
    )
    if (inCards === true) return true
    const written = await mails?.result.then(
      (r) => r.list.some((e) => [...(e.to ?? []), ...(e.cc ?? []), ...(e.bcc ?? [])].some((x) => same(x.email))),
      () => false,
    )
    return written === true
  }

  /** Another device changed the settings. */
  async applyChange(change: StateChange): Promise<void> {
    const state = change.changed[this.#client.ownAccountId]?.WebmailSettings
    if (state !== undefined && state !== this.#state) await this.load()
  }
}
