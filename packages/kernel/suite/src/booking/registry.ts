import type { Cancellable, KeyValueStore } from 'haraka/core'
import { kvLocked } from '../auth/kv-lock.ts'

/** Where a page lives: its owner's account and its id there. */
export interface PageRef {
  readonly account: string
  readonly page: string
}

/** JSON, not a separator character: Postgres text cannot hold NUL. */
const encode = (r: PageRef) => JSON.stringify([r.account, r.page])
function decode(v: string | null): PageRef | null {
  try {
    const [account, page] = JSON.parse(v ?? 'null') as [unknown, unknown]
    return typeof account === 'string' && typeof page === 'string' ? { account, page } : null
  } catch {
    return null
  }
}

/** Where a page is served and what its address is: the same address may exist once per mail domain. */
export interface PageAddress {
  readonly domain: string
  readonly slug: string
}

/** The mail domain of the owner's primary address: where the owner's new pages live. */
export function ownerDomain(owner: { readonly emails: readonly string[]; readonly username: string }): string {
  const address = owner.emails[0] ?? owner.username
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase()
}

const keyOf = ({ domain, slug }: PageAddress) => `booking:slug:${domain}:${slug}`
const lockOf = ({ domain, slug }: PageAddress) => `booking:slug-lock:${domain}:${slug}`
const same = (a: PageRef, b: PageRef) => a.account === b.account && a.page === b.page

/**
 * Address → page, for every worker and node through the server's KV. The pages in their owners' accounts are the truth and
 * this is their index: an entry whose page no longer holds the address (deleted, renamed, its account removed) is free to
 * claim, so a lost write or a crash between the two leaves nothing stuck.
 */
export class SlugRegistry {
  readonly #kv: () => KeyValueStore | undefined
  readonly #holds: (ref: PageRef, slug: string, signal?: Cancellable) => Promise<boolean>

  constructor(
    kv: () => KeyValueStore | undefined,
    holds: (ref: PageRef, slug: string, signal?: Cancellable) => Promise<boolean>,
  ) {
    this.#kv = kv
    this.#holds = holds
  }

  get available(): boolean {
    return this.#kv() !== undefined
  }

  #store(): KeyValueStore {
    const kv = this.#kv()
    if (!kv) throw new Error('booking pages need the key-value service')
    return kv
  }

  async lookup(at: PageAddress, signal?: Cancellable): Promise<PageRef | null> {
    return decode(await this.#store().get(keyOf(at), signal))
  }

  /** Makes `ref` the holder of `at`; false when another page holds it. */
  async claim(at: PageAddress, ref: PageRef, signal?: Cancellable): Promise<boolean> {
    const kv = this.#store()
    return kvLocked(
      kv,
      lockOf(at),
      10,
      async () => {
        const holder = decode(await kv.get(keyOf(at), signal))
        if (holder && !same(holder, ref) && (await this.#holds(holder, at.slug, signal))) return false
        await kv.set(keyOf(at), encode(ref), { keep: true }, signal)
        return true
      },
      signal,
    )
  }

  /** Frees `at` if `ref` holds it. */
  async release(at: PageAddress, ref: PageRef, signal?: Cancellable): Promise<void> {
    const kv = this.#store()
    await kvLocked(
      kv,
      lockOf(at),
      10,
      async () => {
        const holder = decode(await kv.get(keyOf(at), signal))
        if (holder && same(holder, ref)) await kv.delete(keyOf(at), signal)
      },
      signal,
    )
  }
}
