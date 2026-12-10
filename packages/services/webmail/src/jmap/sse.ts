/** One dispatched event of a `text/event-stream` (WHATWG HTML §9.2.6). */
export interface SseEvent {
  readonly event: string
  readonly data: string
  readonly id: string | undefined
  readonly retry: number | undefined
}

/** Incremental parser: feed decoded text in any chunking, get the events completed so far. */
export class SseParser {
  #buffer = ''
  #event = ''
  #data: string[] = []
  #id: string | undefined
  #retry: number | undefined
  /** A chunk ended in CR: a following LF belongs to the same line break. */
  #skipLf = false

  push(chunk: string): SseEvent[] {
    let text = chunk
    if (this.#skipLf && text.startsWith('\n')) text = text.slice(1)
    this.#skipLf = false
    this.#buffer += text
    const events: SseEvent[] = []
    for (;;) {
      const m = /\r\n|\r|\n/.exec(this.#buffer)
      if (m === null) break
      if (m[0] === '\r' && m.index === this.#buffer.length - 1) this.#skipLf = true
      const line = this.#buffer.slice(0, m.index)
      this.#buffer = this.#buffer.slice(m.index + m[0].length)
      const event = this.#line(line)
      if (event !== undefined) events.push(event)
    }
    return events
  }

  #line(line: string): SseEvent | undefined {
    if (line === '') return this.#dispatch()
    if (line.startsWith(':')) return undefined
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') this.#event = value
    else if (field === 'data') this.#data.push(value)
    else if (field === 'id' && !value.includes('\0')) this.#id = value
    else if (field === 'retry' && /^\d+$/.test(value)) this.#retry = Number(value)
    return undefined
  }

  #dispatch(): SseEvent | undefined {
    const data = this.#data
    const event = this.#event
    this.#data = []
    this.#event = ''
    if (data.length === 0) return undefined
    return { event: event || 'message', data: data.join('\n'), id: this.#id, retry: this.#retry }
  }
}
