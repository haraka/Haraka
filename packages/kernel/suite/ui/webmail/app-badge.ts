import { type BadgeDevice, badgeAction, updateBadge } from '../../src/webmail/badge.ts'
import { appIcon, writeSetting } from './app-icon.ts'

/** Keeps the app icon's badge equal to the Inbox unread count of the signed-in page (see badgeAction). */
export class AppBadge {
  readonly supported: boolean
  readonly #device: BadgeDevice
  readonly #loaded: Promise<void>
  #enabled = true
  #unread: number | null = null
  #signedIn = false
  /** What the badge shows after the last write; null when unknown, so the next one is written whatever it is. */
  #shown: number | null = null
  #queue: Promise<void> = Promise.resolve()

  constructor(device: BadgeDevice) {
    this.#device = device
    this.supported = device.supported
    this.#loaded = device.enabled().then(
      (on) => {
        this.#enabled = on
      },
      () => {},
    )
  }

  async enabled(): Promise<boolean> {
    await this.#loaded
    return this.#enabled
  }

  async enable(on: boolean): Promise<void> {
    await this.#loaded
    this.#enabled = on
    await writeSetting(on).catch(() => {})
    await this.#apply()
  }

  /** The Inbox's unread emails; null while the folders are not loaded. */
  unread(count: number | null): Promise<void> {
    this.#signedIn = true
    this.#unread = count
    return this.#apply()
  }

  signedOut(): Promise<void> {
    this.#signedIn = false
    this.#unread = null
    return this.#apply()
  }

  /** Writes the badge again whatever it shows: the service worker may have set another number meanwhile. */
  again(): Promise<void> {
    this.#shown = null
    return this.#apply()
  }

  #apply(): Promise<void> {
    this.#queue = this.#queue.then(async () => {
      await this.#loaded
      const action = badgeAction({
        supported: this.supported,
        enabled: this.#enabled,
        signedIn: this.#signedIn,
        unread: this.#unread,
        shown: this.#shown,
      })
      if (action.kind === 'leave') return
      const done = await updateBadge(action, this.#device)
      this.#shown = !done ? null : action.kind === 'set' ? action.count : 0
    })
    return this.#queue
  }
}

export const appBadge = new AppBadge(appIcon(navigator))
