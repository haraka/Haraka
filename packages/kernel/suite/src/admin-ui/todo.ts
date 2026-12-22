import type { ApiClient } from './api.ts'

/** `GET /api/v1/todo`: what waits for an admin, one count per section of the navigation that deals with it. */
export interface TodoCounts {
  /** Posts held for moderation on every list (`groups`). */
  readonly lists: number
  /** `lists` by list, ordered by address. */
  readonly heldLists: readonly { readonly list: string; readonly address: string; readonly held: number }[]
  /** Domains whose latest DNS check fails a required record or the reverse DNS (`domains`). */
  readonly dns: number
  /** ACME orders that failed and that no later order replaced (`certificates`). */
  readonly certificates: number
  /** Listed, unmuted (address, list) pairs of the server's sending addresses (`domains`); operators only. */
  readonly blocklists: number
  /** 1 while the caller still has the password quickstart generated (`me`). */
  readonly password: number
  /** Booking pages that ask for video calls while no video provider is loaded; operators only. */
  readonly video: number
  /** `video` by page. */
  readonly videoPages: readonly { readonly slug: string; readonly owner: string }[]
  /** 1 while the blob garbage collection, the Trash sweep or the scheduled backup fails or has not succeeded for three of its intervals (the backup: `alert_after`); operators only. */
  readonly storage?: number
  readonly total: number
}

export class TodoApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  /** The server counts what the caller may see: tenant admins their own tenant's DNS problems; a plain user gets 403. */
  counts = (): Promise<TodoCounts> => this.#api.get('/todo')
}
