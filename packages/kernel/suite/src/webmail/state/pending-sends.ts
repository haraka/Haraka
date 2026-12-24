import { parseAddresses } from '../compose.ts'
import { compose } from '../compose.i18n.ts'
import { displayName } from '../format.ts'
import type { ComposeController, ComposeState, Timers } from './compose.ts'
import { Store } from './store.ts'

/** What the user sees of a send: it is being saved and submitted, held for undo, out, or refused. */
export type PendingPhase = 'preparing' | 'scheduled' | 'sent' | 'failed'

export interface PendingSend {
  readonly id: number
  readonly c: ComposeController
  readonly phase: PendingPhase
  /** When the undo window ends (ms since epoch), while `scheduled`. */
  readonly sendAt: number | null
  /** Why a `failed` send did not go out. */
  readonly error: string | null
  /** 'To Ann, Bob · Re: budget' */
  readonly summary: string
}

export interface PendingSendsState {
  /** Oldest first. */
  readonly items: readonly PendingSend[]
}

export interface PendingSendsOptions {
  /** Puts a compose back in front of the user: after an undo, or for the draft of a failed send. */
  readonly reopen: (c: ComposeController) => void
  readonly timers?: Timers
  /** How long a sent message stays listed. */
  readonly sentMs?: number
}

/** The sends shown at once; the older ones are counted. */
const MAX_SHOWN = 3
const SUMMARY_NAMES = 2

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

interface Entry {
  readonly id: number
  readonly c: ComposeController
  readonly summary: string
  /** `send()` has answered; an editing compose is then a refused send, not one still being saved. */
  settled: boolean
  undoing: boolean
  sentTimer: unknown
  off: () => void
}

/**
 * The sends whose compose pane is gone: each controller is owned here from the Send click until the message is out,
 * undone or refused. The controller keeps the send itself (and, on a server that can hold mail, the held submission
 * survives a closed tab); this lists them.
 */
export class PendingSends {
  readonly store = new Store<PendingSendsState>({ items: [] })
  readonly #entries = new Map<number, Entry>()
  readonly #reopen: (c: ComposeController) => void
  readonly #timers: Timers
  readonly #sentMs: number
  #seq = 0

  constructor(opts: PendingSendsOptions) {
    this.#reopen = opts.reopen
    this.#timers = opts.timers ?? realTimers
    this.#sentMs = opts.sentMs ?? 3000
  }

  get items(): readonly PendingSend[] {
    return this.store.get().items
  }

  /** Sends `c` and lists it; the caller has checked `c.problem()`. */
  start(c: ComposeController): void {
    this.#seq += 1
    const entry: Entry = {
      id: this.#seq,
      c,
      summary: summaryOf(c.state),
      settled: false,
      undoing: false,
      sentTimer: undefined,
      off: c.store.subscribe(() => this.#sync(entry)),
    }
    this.#entries.set(entry.id, entry)
    this.#sync(entry)
    c.send().then(() => this.#settle(entry))
  }

  /** Cancels the send; once the window has ended it stands and the item reads sent. */
  async undo(id: number): Promise<void> {
    const entry = this.#entries.get(id)
    if (entry === undefined) return
    entry.undoing = true
    try {
      await entry.c.undoSend()
    } finally {
      entry.undoing = false
    }
  }

  /** Undoes the newest send still in its window. False when there is none. */
  async undoLatest(): Promise<boolean> {
    const latest = this.items.findLast((i) => i.phase === 'scheduled')
    if (latest === undefined) return false
    await this.undo(latest.id)
    return true
  }

  /** Reopens the draft of a failed send. */
  openDraft(id: number): void {
    const entry = this.#entries.get(id)
    if (entry === undefined) return
    this.#remove(entry)
    this.#reopen(entry.c)
  }

  dismiss(id: number): void {
    const entry = this.#entries.get(id)
    if (entry !== undefined) this.#remove(entry)
  }

  #settle(entry: Entry): void {
    entry.settled = true
    this.#sync(entry)
  }

  #sync(entry: Entry): void {
    if (!this.#entries.has(entry.id)) return
    const s = entry.c.state
    if (s.status === 'editing' && entry.undoing) {
      this.#remove(entry)
      this.#reopen(entry.c)
      return
    }
    if (s.status === 'sent' && entry.sentTimer === undefined)
      entry.sentTimer = this.#timers.set(() => this.#remove(entry), this.#sentMs)
    this.#show({
      id: entry.id,
      c: entry.c,
      phase: phaseOf(s, entry.settled),
      sendAt: s.status === 'scheduled' ? s.sendAt : null,
      error: s.status === 'editing' && entry.settled ? (s.error ?? compose.t('pending.refused')) : null,
      summary: entry.summary,
    })
  }

  #show(next: PendingSend): void {
    const items = this.items
    const at = items.findIndex((i) => i.id === next.id)
    const same = items[at]
    if (same !== undefined && same.phase === next.phase && same.sendAt === next.sendAt && same.error === next.error)
      return
    this.store.set({ items: at < 0 ? [...items, next] : items.map((i, n) => (n === at ? next : i)) })
  }

  #remove(entry: Entry): void {
    entry.off()
    this.#timers.clear(entry.sentTimer)
    this.#entries.delete(entry.id)
    this.store.set({ items: this.items.filter((i) => i.id !== entry.id) })
  }
}

function phaseOf(s: ComposeState, settled: boolean): PendingPhase {
  if (s.status === 'scheduled') return 'scheduled'
  if (s.status === 'sent') return 'sent'
  return s.status === 'editing' && settled ? 'failed' : 'preparing'
}

/** The sends to show: at most three, oldest first; a failure keeps its place over newer sends. */
export function shownSends(items: readonly PendingSend[]): { shown: readonly PendingSend[]; hidden: number } {
  const failed = items.filter((i) => i.phase === 'failed').slice(-MAX_SHOWN)
  const room = MAX_SHOWN - failed.length
  const rest = items.filter((i) => i.phase !== 'failed')
  const keep = new Set([...failed, ...(room > 0 ? rest.slice(-room) : [])].map((i) => i.id))
  return { shown: items.filter((i) => keep.has(i.id)), hidden: items.length - keep.size }
}

function summaryOf(s: ComposeState): string {
  const { draft } = s
  const people = parseAddresses(draft.to.trim() === '' ? `${draft.cc}, ${draft.bcc}` : draft.to)
  const names = people.slice(0, SUMMARY_NAMES).map(displayName).join(', ')
  const subject = draft.subject.trim() || compose.t('subject.none')
  return people.length > SUMMARY_NAMES
    ? compose.t('pending.summary.more', { names, count: people.length - SUMMARY_NAMES, subject })
    : compose.t('pending.summary', { names, subject })
}
