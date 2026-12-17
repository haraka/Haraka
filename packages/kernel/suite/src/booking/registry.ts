import type { Cancellable, KeyValueStore } from 'haraka/core'
import { kvLocked } from '../auth/kv-lock.ts'

/** Where a page lives: its owner's account and its id there. */
export interface PageRef {
  readonly account: string
  readonly page: string
}

const SEP = '\u0000'
const encode = (r: PageRef) => `${r.account}${SEP}${r.page}`
function decode(v: string | null): PageRef | null {
  const at = v === null ? -1 : v.indexOf(SEP)
  return at < 0 ? null : { account: (v as string).slice(0, at), page: (v as string).slice(at + 1) }
}
const same = (a: PageRef, b: PageRef) => a.account === b.account && a.page === b.page

/**
 * Slug → page, for every worker and node through the server's KV. The pages in their owners' accounts are the truth and
 * this is their index: an entry whose page no longer holds the slug (deleted, renamed, its account removed) is free to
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

  async lookup(slug: string, signal?: Cancellable): Promise<PageRef | null> {
    return decode(await this.#store().get(`booking:slug:${slug}`, signal))
  }

  /** Makes `ref` the holder of `slug`; false when another page holds it. */
  async claim(slug: string, ref: PageRef, signal?: Cancellable): Promise<boolean> {
    const kv = this.#store()
    return kvLocked(
      kv,
      `booking:slug-lock:${slug}`,
      10,
      async () => {
        const holder = decode(await kv.get(`booking:slug:${slug}`, signal))
        if (holder && !same(holder, ref) && (await this.#holds(holder, slug, signal))) return false
        await kv.set(`booking:slug:${slug}`, encode(ref), { keep: true }, signal)
        return true
      },
      signal,
    )
  }

  /** Frees `slug` if `ref` holds it. */
  async release(slug: string, ref: PageRef, signal?: Cancellable): Promise<void> {
    const kv = this.#store()
    await kvLocked(
      kv,
      `booking:slug-lock:${slug}`,
      10,
      async () => {
        const holder = decode(await kv.get(`booking:slug:${slug}`, signal))
        if (holder && same(holder, ref)) await kv.delete(`booking:slug:${slug}`, signal)
      },
      signal,
    )
  }
}
