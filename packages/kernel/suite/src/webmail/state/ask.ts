import { Store } from './store.ts'

interface Base {
  readonly title: string
  /** The button that answers yes. */
  readonly confirm: string
}

export interface ConfirmOptions extends Base {
  readonly message?: string
  /** The yes answer deletes or discards something. */
  readonly danger?: boolean
}

export interface TextOptions extends Base {
  readonly label: string
  readonly initial?: string
  readonly placeholder?: string
}

export type Question =
  | ({ readonly kind: 'confirm'; readonly id: number } & ConfirmOptions)
  | ({ readonly kind: 'text'; readonly id: number } & TextOptions)

interface Waiting {
  readonly question: Question
  readonly resolve: (answer: boolean | string | null) => void
}

/**
 * Questions for the person, one on screen at a time, in the place of `window.confirm` and `window.prompt`. A question
 * asked while another is open waits its turn. A confirm answers `false` and a text question `null` when dismissed.
 */
export class Asker {
  readonly store = new Store<{ readonly current: Question | null }>({ current: null })
  readonly #queue: Waiting[] = []
  #open: Waiting | null = null
  #seq = 0

  confirm(options: ConfirmOptions): Promise<boolean> {
    return this.#ask({ kind: 'confirm', id: ++this.#seq, ...options }) as Promise<boolean>
  }

  /** The trimmed text, or `null` when the person cancelled or left it empty. */
  text(options: TextOptions): Promise<string | null> {
    return this.#ask({ kind: 'text', id: ++this.#seq, ...options }) as Promise<string | null>
  }

  /** The person's answer to the question on screen: `true`/`false` for a confirm, the text or `null` for a text question. */
  answer(id: number, value: boolean | string | null): void {
    const open = this.#open
    if (open === null || open.question.id !== id) return
    const text = typeof value === 'string' ? value.trim() : ''
    open.resolve(open.question.kind === 'confirm' ? value === true : text === '' ? null : text)
    this.#open = null
    this.#next()
  }

  /** Dismisses every question: sign-out, or the host leaving the screen. */
  close(): void {
    for (const w of [this.#open, ...this.#queue]) w?.resolve(w.question.kind === 'confirm' ? false : null)
    this.#open = null
    this.#queue.length = 0
    this.store.set({ current: null })
  }

  #ask(question: Question): Promise<boolean | string | null> {
    return new Promise((resolve) => {
      this.#queue.push({ question, resolve })
      if (this.#open === null) this.#next()
    })
  }

  #next(): void {
    this.#open = this.#queue.shift() ?? null
    this.store.set({ current: this.#open?.question ?? null })
  }
}
