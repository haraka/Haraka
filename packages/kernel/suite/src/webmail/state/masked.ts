import { maskedIdOf } from '../../masked-keyword.ts'
import { JmapError, type JmapClient } from '../jmap/client.ts'
import { CAPABILITY, type GetResponse, type SetResponse, type StateChange } from '../jmap/types.ts'
import { Store } from './store.ts'

export type MaskedState = 'pending' | 'enabled' | 'disabled' | 'deleted'

/** A JMAP MaskedEmail (Fastmail's extension). */
export interface MaskedEmail {
  readonly id: string
  readonly email: string
  readonly state: MaskedState
  readonly forDomain: string
  readonly description: string
  readonly createdAt: string
  readonly lastMessageAt: string | null
}

/** What a masked address is called: its label, else the site it is for, else the address. */
export function maskedLabel(m: MaskedEmail): string {
  if (m.description) return m.description
  try {
    if (m.forDomain) return new URL(m.forDomain).host
  } catch {
    return m.forDomain
  }
  return m.email
}

const check = (res: SetResponse<unknown>, id: string): void => {
  const err = res.notCreated?.[id] ?? res.notUpdated?.[id]
  if (err !== undefined) throw new JmapError(err.type, err.description ?? err.type)
}

/**
 * The user's masked addresses. Each pending or enabled one is also an Identity, so a change reloads the identities
 * (`identitiesChanged`).
 */
export class MaskedModel {
  readonly store = new Store<{ readonly list: readonly MaskedEmail[] }>({ list: [] })
  readonly #client: JmapClient
  readonly #identitiesChanged: () => Promise<void>
  #state: string | null = null

  constructor(client: JmapClient, identitiesChanged: () => Promise<void>) {
    this.#client = client
    this.#identitiesChanged = identitiesChanged
  }

  get supported(): boolean {
    return this.#client.hasCapability(CAPABILITY.masked)
  }

  get list(): readonly MaskedEmail[] {
    return this.store.get().list
  }

  async load(): Promise<void> {
    if (!this.supported) return
    const res = await this.#client.call<GetResponse<MaskedEmail>>('MaskedEmail/get', { ids: null })
    this.#state = res.state
    this.store.set({ list: res.list.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)) })
  }

  /** A new enabled address: one made here is meant to be used now, so it skips Fastmail's expiring `pending`. */
  async create(input: { readonly description?: string; readonly forDomain?: string } = {}): Promise<MaskedEmail> {
    const res = await this.#client.call<SetResponse<MaskedEmail>>('MaskedEmail/set', {
      create: { m: { state: 'enabled', ...input } },
    })
    check(res, 'm')
    await this.#changed()
    return this.list.find((m) => m.id === res.created?.m?.id) as MaskedEmail
  }

  async setState(id: string, state: MaskedState): Promise<void> {
    check(await this.#client.call<SetResponse<MaskedEmail>>('MaskedEmail/set', { update: { [id]: { state } } }), id)
    await this.#changed()
  }

  async #changed(): Promise<void> {
    await this.load()
    await this.#identitiesChanged()
  }

  /** The masked address a message came to, by the keyword delivery set. */
  of(keywords: Readonly<Record<string, boolean>>): MaskedEmail | null {
    const id = maskedIdOf(keywords)
    return id === null ? null : (this.list.find((m) => m.id === id) ?? null)
  }

  isMasked(email: string): boolean {
    const lower = email.toLowerCase()
    return this.list.some((m) => m.email === lower)
  }

  /** Another device changed them. */
  async applyChange(change: StateChange): Promise<void> {
    const state = change.changed[this.#client.ownAccountId]?.MaskedEmail
    if (state !== undefined && state !== this.#state) await this.load()
  }
}
