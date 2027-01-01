import type { Id } from '../jmap/types.ts'
import type { ComposeController } from './compose.ts'
import { Store } from './store.ts'

/** `full` fills the reading pane; a `docked` window floats at the bottom right; `minimized` is a docked window folded to its title bar. */
export type WindowMode = 'docked' | 'minimized' | 'full'

export interface ComposeWindow {
  readonly id: number
  readonly c: ComposeController
  readonly mode: WindowMode
  /** The saved draft this window was opened from; `null` for a new message, a reply or a reopened send. */
  readonly openedFrom: Id | null
  /** Rises with every use; the least recently used docked window is the first to fold away. */
  readonly used: number
}

export interface ComposeWindowsState {
  /** In the order they were opened. */
  readonly items: readonly ComposeWindow[]
  readonly focused: number | null
  /** Rises with each `focus()`: the window shows it by moving the keyboard focus into itself. */
  readonly request: number
}

export type OpenResult =
  | { readonly kind: 'opened'; readonly window: ComposeWindow }
  /** The draft is already in a window: that one has the focus now. */
  | { readonly kind: 'existing'; readonly window: ComposeWindow }
  /** Too many windows: the oldest folded one has the focus now, nothing was opened. */
  | { readonly kind: 'full'; readonly window: ComposeWindow | null }

export interface ComposeWindowsOptions {
  /** Windows open at once; the rest fold to a title bar. */
  readonly capacity?: number
  /** Windows of any mode at once. */
  readonly maxTotal?: number
}

export const DOCK_CAPACITY = 3
export const DOCK_MAX_TOTAL = 6
/** Docked windows are this wide; there is no resize. */
export const DOCK_WIDTH = 520
export const DOCK_GAP = 8
/** Room kept beside the open windows for one folded title bar. */
const DOCK_FOLDED = 144
const DOCK_MARGIN = 16

/** The centred shell of styles.css (`--shell-max`). */
const SHELL_MAX = 1680

/** How many docked windows fit beside each other in a viewport this wide, between 1 and `DOCK_CAPACITY`. */
export function dockCapacity(viewportWidth: number): number {
  const inset = Math.max(DOCK_MARGIN, (viewportWidth - SHELL_MAX) / 2 + DOCK_MARGIN)
  const room = viewportWidth - inset - DOCK_MARGIN - DOCK_FOLDED + DOCK_GAP
  return Math.min(DOCK_CAPACITY, Math.max(1, Math.floor(room / (DOCK_WIDTH + DOCK_GAP))))
}

const isOver = (s: ComposeController['state']): boolean => s.status === 'closed' || s.status === 'sent'

/**
 * The compose windows on screen. Each window owns one `ComposeController`; this lists them, decides which are open,
 * folded or full pane, and removes a window once its compose is closed or sent.
 */
export class ComposeWindows {
  readonly store = new Store<ComposeWindowsState>({ items: [], focused: null, request: 0 })
  readonly #watch = new Map<number, () => void>()
  readonly #maxTotal: number
  #capacity: number
  #narrow = false
  #seq = 0
  #clock = 0

  constructor(opts: ComposeWindowsOptions = {}) {
    this.#capacity = opts.capacity ?? DOCK_CAPACITY
    this.#maxTotal = opts.maxTotal ?? DOCK_MAX_TOTAL
  }

  get items(): readonly ComposeWindow[] {
    return this.store.get().items
  }

  get focused(): ComposeWindow | undefined {
    return this.items.find((w) => w.id === this.store.get().focused)
  }

  get full(): ComposeWindow | undefined {
    return this.items.find((w) => w.mode === 'full')
  }

  window(id: number): ComposeWindow | undefined {
    return this.items.find((w) => w.id === id)
  }

  /**
   * Opens `c`: docked, or in the full pane. A phone-sized viewport always takes the full pane and keeps one window: the
   * others are closed, saving their drafts. A full pane replaces the window that held it.
   */
  open(c: ComposeController, layout: 'docked' | 'full', openedFrom: Id | null = null): OpenResult {
    // Opening one draft twice would make each autosave destroy the other's copy.
    const mine = draftIds(c, openedFrom)
    const twin = this.items.find((w) => w.c === c || draftIds(w.c, w.openedFrom).some((id) => mine.includes(id)))
    if (twin !== undefined) {
      this.focus(twin.id)
      return { kind: 'existing', window: this.window(twin.id) as ComposeWindow }
    }
    const mode: WindowMode = this.#narrow || layout === 'full' ? 'full' : 'docked'
    const replaced = this.#narrow ? this.items : mode === 'full' ? this.items.filter((w) => w.mode === 'full') : []
    if (this.items.length - replaced.length >= this.#maxTotal) return { kind: 'full', window: this.#foldedOldest() }
    for (const w of replaced) this.#drop(w)
    const window: ComposeWindow = { id: ++this.#seq, c, mode, openedFrom, used: ++this.#clock }
    this.#watch.set(
      window.id,
      c.store.subscribe(() => {
        if (isOver(c.state)) this.remove(c)
      }),
    )
    this.store.set((s) => ({ items: [...s.items, window], focused: window.id }))
    this.#fit(window.id)
    return { kind: 'opened', window }
  }

  /** Takes `c` off the screen without closing it: a send hands the compose to the pending sends. */
  remove(c: ComposeController): void {
    const gone = this.items.find((w) => w.c === c)
    if (gone !== undefined) this.#drop(gone, false)
  }

  /** Closes the compose, saving unsaved changes; the window goes once it is closed. */
  close(id: number): void {
    this.window(id)
      ?.c.close()
      .catch(() => {})
  }

  /** Gives the window the keyboard focus; a folded window opens. */
  focus(id: number): void {
    const w = this.window(id)
    if (w === undefined) return
    this.#set(id, { mode: w.mode === 'minimized' ? 'docked' : w.mode, used: ++this.#clock })
    this.store.set((s) => ({ focused: id, request: s.request + 1 }))
    this.#fit(id)
  }

  /** The window the keyboard is in; it changes nothing on screen. */
  follow(id: number): void {
    if (this.window(id) === undefined || this.store.get().focused === id) return
    this.#set(id, { used: ++this.#clock })
    this.store.set({ focused: id })
  }

  minimize(id: number): void {
    const w = this.window(id)
    if (w === undefined || w.mode !== 'docked') return
    this.#set(id, { mode: 'minimized' })
    this.#refocus(id)
  }

  /** Moves a window to the full pane; the window that held it goes back to the dock. */
  expand(id: number): void {
    const w = this.window(id)
    if (w === undefined || w.mode === 'full') return
    const held = this.full
    if (held !== undefined) this.#set(held.id, { mode: 'docked' })
    this.#set(id, { mode: 'full', used: ++this.#clock })
    this.store.set({ focused: id })
  }

  /** The viewport changed: how many windows fit, and whether it is phone-sized. */
  setViewport(v: { readonly narrow: boolean; readonly capacity: number }): void {
    this.#capacity = v.capacity
    if (v.narrow && !this.#narrow) {
      const keep = this.focused ?? this.items.at(-1)
      for (const w of this.items) if (w !== keep) this.#drop(w)
      if (keep !== undefined) this.#set(keep.id, { mode: 'full' })
    }
    this.#narrow = v.narrow
    this.#fit(this.store.get().focused)
  }

  /** Saves the unsaved drafts of every window (the page is going away). */
  saveAll(): void {
    for (const { c } of this.items) if (c.state.status === 'editing' && c.state.dirty) c.save().catch(() => {})
  }

  get uploading(): boolean {
    return this.items.some((w) => w.c.state.uploads > 0)
  }

  #foldedOldest(): ComposeWindow | null {
    const oldest = this.items.find((w) => w.mode === 'minimized') ?? this.focused ?? null
    if (oldest !== null) this.focus(oldest.id)
    return oldest
  }

  /** Folds the least recently used docked windows beyond the capacity; `keep` is never one. */
  #fit(keep: number | null): void {
    for (;;) {
      const docked = this.items.filter((w) => w.mode === 'docked')
      if (docked.length <= this.#capacity) return
      const least = docked.filter((w) => w.id !== keep).sort((a, b) => a.used - b.used)[0]
      if (least === undefined) return
      this.#set(least.id, { mode: 'minimized' })
    }
  }

  #set(id: number, patch: Partial<Pick<ComposeWindow, 'mode' | 'used'>>): void {
    this.store.set((s) => ({ items: s.items.map((w) => (w.id === id ? { ...w, ...patch } : w)) }))
  }

  /** Removes the window; `close` also closes its compose, which saves an unsaved draft. */
  #drop(w: ComposeWindow, close = true): void {
    this.#watch.get(w.id)?.()
    this.#watch.delete(w.id)
    this.store.set((s) => ({ items: s.items.filter((x) => x.id !== w.id) }))
    this.#refocus(w.id)
    if (close) w.c.close().catch(() => {})
  }

  /** When the focused window leaves or folds, the most recently used open window has the focus. */
  #refocus(left: number): void {
    if (this.store.get().focused !== left) return
    const next = this.items.filter((w) => w.id !== left && w.mode !== 'minimized').sort((a, b) => b.used - a.used)[0]
    this.store.set({ focused: next?.id ?? null })
  }
}

/** The saved drafts a window stands for: the one it was opened from, and the latest save (each save replaces the Email). */
function draftIds(c: ComposeController, openedFrom: Id | null): Id[] {
  return [openedFrom, c.state.savedId].filter((id) => id !== null)
}
