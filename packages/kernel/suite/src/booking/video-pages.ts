import type { Cancellable, KeyValueStore } from 'haraka/core'
import { kvLocked } from '../auth/kv-lock.ts'

/** A page that asks for video calls, as the operator sees it: its address and whose it is. */
export interface VideoPage {
  readonly slug: string
  /** The owner's login name (an address): the admin UI's, never a visitor's. */
  readonly owner: string
}

/** A page that asks for video calls: its owner's account, its id there and its address. */
export interface VideoPageRef {
  readonly account: string
  readonly page: string
  readonly slug: string
}

const KEY = 'booking:video-pages'
const LOCK = 'booking:video-lock'
const SEP = '\u0000'
const keyOf = (r: { readonly account: string; readonly page: string }) => `${r.account}${SEP}${r.page}`

/**
 * The pages with video on, for the operator's to-do count. The pages in their owners' accounts are the truth and this
 * is their index, as the slug index is: an entry whose page no longer asks for video is dropped as it is read.
 */
export class VideoPages {
  readonly #kv: () => KeyValueStore | undefined

  constructor(kv: () => KeyValueStore | undefined) {
    this.#kv = kv
  }

  async list(signal?: Cancellable): Promise<readonly VideoPageRef[]> {
    const kv = this.#kv()
    const raw = kv && (await kv.get(KEY, signal))
    if (!raw) return []
    try {
      const parsed: unknown = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as VideoPageRef[]) : []
    } catch {
      // an index nobody can read counts nothing; its entries come back as their pages are saved
      return []
    }
  }

  /** Records whether `page` asks for video calls; one that stopped asking leaves the index. */
  async set(page: VideoPageRef & { readonly video: boolean }, signal?: Cancellable): Promise<void> {
    const kv = this.#kv()
    if (!kv) return
    await kvLocked(
      kv,
      LOCK,
      10,
      async () => {
        const entries = new Map((await this.list(signal)).map((e) => [keyOf(e), e]))
        if (page.video) entries.set(keyOf(page), { account: page.account, page: page.page, slug: page.slug })
        else entries.delete(keyOf(page))
        await kv.set(KEY, JSON.stringify([...entries.values()]), { keep: true }, signal)
      },
      signal,
    )
  }
}
