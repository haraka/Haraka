/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { diagnosticChannel } from './diagnostics-publish.ts'

/** Plaintext bytes every open spool of this process holds on disk; the `haraka_spool_bytes` gauge reads it. */
let openBytes = 0
export const openSpoolBytes = (): number => openBytes

/** Plaintext bytes per frame; each frame is sealed on its own so readers can start anywhere. */
export const FRAME = 64 * 1024
const TAG = 16
const SLOT = FRAME + TAG
/** One write carries at most this many frames. */
const BATCH = 16
/** Plaintext bytes waiting for the disk past which a reader of the network stops reading; it reads again below half. */
export const SPOOL_WINDOW = 1 << 20

const pauseChannel = diagnosticChannel('haraka:spool:pause')

/** Creates the file and unlinks it at once: from then on only this descriptor reaches the bytes. */
async function openAnonymous(dir: string): Promise<FileHandle> {
  const name = path.join(dir, `haraka-spool-${process.pid}-${randomUUID()}`)
  const handle = await fsp.open(name, 'wx+', 0o600)
  await fsp.unlink(name)
  return handle
}

/** The file seam: tests swap `open` to keep the file visible or to slow its writes. */
export const spoolFiles = { open: openAnonymous }

const nonce = (frame: number): Buffer => {
  const iv = Buffer.alloc(12)
  iv.writeUIntBE(frame, 6, 6)
  return iv
}

/**
 * A message body on disk (v3 `spool_after`), unreadable to anyone but this process: the file is unlinked as soon as
 * it is open, and every 64 KiB frame is sealed with AES-256-GCM under a key that lives only in this object, with the
 * frame number as nonce. A crash leaves no file, and the blocks it used hold only ciphertext. The
 * SMTP session and LMTP-in (deliver) spill bodies to it; deliver copies a body it cannot re-read to it.
 *
 * `write` never waits: frames queue in memory and one writer drains them; `backlog` is what is still in memory, and
 * the caller stops reading its socket while it is large (`SpoolPause`, `drained`).
 */
export class Spool {
  readonly #key = randomBytes(32)
  readonly #file: Promise<FileHandle>
  /** Sealed frames waiting for the writer, in order, with their plaintext for readers that get there first. */
  readonly #queued = new Map<number, { plain: Buffer; sealed: Buffer[] }>()
  #partial = Buffer.allocUnsafe(FRAME)
  #partialLen = 0
  #frames = 0
  #size = 0
  #writing: Promise<void> | null = null
  #error: Error | null = null
  #closed = false
  #waiters: { below: number; resolve: () => void }[] = []

  constructor(dir: string) {
    this.#file = spoolFiles.open(dir)
    this.#file.catch((err: unknown) => this.#fail(err))
  }

  /** Plaintext bytes written. */
  get size(): number {
    return this.#size
  }

  /** Plaintext bytes in memory, not yet on disk. */
  get backlog(): number {
    return this.#queued.size * FRAME + this.#partialLen
  }

  /** The first write or open error; later writes are dropped. */
  get error(): Error | null {
    return this.#error
  }

  write(chunk: Uint8Array): void {
    if (this.#error !== null || this.#closed) return
    let off = 0
    while (off < chunk.length) {
      const n = Math.min(FRAME - this.#partialLen, chunk.length - off)
      this.#partial.set(chunk.subarray(off, off + n), this.#partialLen)
      this.#partialLen += n
      off += n
      if (this.#partialLen === FRAME) this.#seal()
    }
    this.#size += chunk.length
    openBytes += chunk.length
    this.#pump()
  }

  /** Resolves once the backlog is at most `below` bytes, or the spool failed. */
  drained(below: number): Promise<void> {
    if (this.backlog <= below || this.#error !== null) return Promise.resolve()
    return new Promise((resolve) => this.#waiters.push({ below, resolve }))
  }

  /** Writes the last partial frame and waits for the writer; throws the spool's error. */
  async end(): Promise<void> {
    if (this.#partialLen > 0) this.#seal()
    this.#pump()
    await this.drained(0)
    if (this.#error !== null) throw this.#error
  }

  /** The plaintext of `[start, end)`, frame by frame. */
  async *read(start: number, end: number): AsyncGenerator<Buffer> {
    for (let f = Math.floor(start / FRAME); f * FRAME < end; f++) {
      const plain = await this.#frame(f)
      const from = Math.max(0, start - f * FRAME)
      const to = Math.min(plain.length, end - f * FRAME)
      if (to > from) yield plain.subarray(from, to)
    }
  }

  /** The plaintext of `[start, end)` as a stream; each call is an independent reader. */
  stream(start = 0, end = this.#size): ReadableStream<Uint8Array> {
    const parts: AsyncIterator<Buffer> = this.read(start, end)
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await parts.next()
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      },
      async cancel() {
        await parts.return?.()
      },
    })
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    openBytes -= this.#size
    await this.#writing
    this.#queued.clear()
    this.#release()
    try {
      await (await this.#file).close()
    } catch {
      // open failed: the error is already this.#error, and there is nothing to close
    }
  }

  async #frame(f: number): Promise<Buffer> {
    const queued = this.#queued.get(f)
    if (queued) return queued.plain
    if (f === this.#frames) return Buffer.from(this.#partial.subarray(0, this.#partialLen))
    if (this.#error !== null) throw this.#error
    const len = Math.min(FRAME, this.#size - f * FRAME)
    const sealed = Buffer.allocUnsafe(len + TAG)
    const { bytesRead } = await (await this.#file).read(sealed, 0, len + TAG, f * SLOT)
    const d = createDecipheriv('aes-256-gcm', this.#key, nonce(f), { authTagLength: TAG })
    d.setAuthTag(sealed.subarray(len, bytesRead))
    const plain = d.update(sealed.subarray(0, len))
    d.final()
    return plain
  }

  #seal(): void {
    const plain = this.#partial.subarray(0, this.#partialLen)
    const c = createCipheriv('aes-256-gcm', this.#key, nonce(this.#frames))
    const sealed = [c.update(plain), c.final(), c.getAuthTag()]
    this.#queued.set(this.#frames++, { plain, sealed })
    this.#partial = Buffer.allocUnsafe(FRAME)
    this.#partialLen = 0
  }

  #pump(): void {
    if (this.#writing !== null || this.#queued.size === 0 || this.#error !== null) return
    this.#writing = this.#drainQueue().finally(() => {
      this.#writing = null
      this.#release()
      this.#pump()
    })
  }

  async #drainQueue(): Promise<void> {
    try {
      const file = await this.#file
      const [first] = this.#queued.keys() as MapIterator<number>
      const batch: number[] = []
      for (let f = first as number; batch.length < BATCH && this.#queued.has(f); f++) batch.push(f)
      const parts = batch.flatMap((f) => (this.#queued.get(f) as { sealed: Buffer[] }).sealed)
      const total = parts.reduce((n, p) => n + p.length, 0)
      const { bytesWritten } = await file.writev(parts, (first as number) * SLOT)
      if (bytesWritten !== total) throw new Error(`spool: short write (${bytesWritten} of ${total} bytes)`)
      for (const f of batch) this.#queued.delete(f)
    } catch (err) {
      this.#fail(err)
    }
  }

  #fail(err: unknown): void {
    this.#error ??= err as Error
    this.#queued.clear()
    this.#release()
  }

  #release(): void {
    const backlog = this.backlog
    this.#waiters = this.#waiters.filter((w) => {
      if (backlog > w.below && this.#error === null && !this.#closed) return true
      w.resolve()
      return false
    })
  }
}

/** Submits the wire driver's `pause-reading`/`resume-reading` and carries the connection's id for the channel. */
export interface SpoolReader {
  readonly id: string
  submit(input: { readonly type: 'pause-reading' } | { readonly type: 'resume-reading' }): void
}

/**
 * Socket backpressure for a spool: `check` stops the connection's reader while more than
 * `SPOOL_WINDOW` bytes wait for the disk, and resumes it once half of that is left. Memory per message stays bounded
 * whatever the disk does.
 */
export class SpoolPause {
  readonly #conn: SpoolReader
  #paused = false

  constructor(conn: SpoolReader) {
    this.#conn = conn
  }

  /** True while the reader is stopped. */
  get paused(): boolean {
    return this.#paused
  }

  check(spool: Spool | null): void {
    if (spool === null || this.#paused || spool.backlog <= SPOOL_WINDOW) return
    this.#paused = true
    this.#conn.submit({ type: 'pause-reading' })
    if (pauseChannel.hasSubscribers) pauseChannel.publish({ session: this.#conn.id })
    void spool.drained(SPOOL_WINDOW / 2).then(() => {
      this.#paused = false
      this.#conn.submit({ type: 'resume-reading' })
    })
  }
}
