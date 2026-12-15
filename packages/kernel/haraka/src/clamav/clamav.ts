import net from 'node:net'
import { type Cancellable, defineCheckFor, type MessageBody } from '#core'
import { type Infer, schema } from '@haraka/config/schema'
import type { SmtpHooks, SmtpNeeds } from '../smtp/hooks.ts'

export const clamavConfigShape = {
  main: {
    /** clamd's TCP socket (`TCPSocket` in clamd.conf), or a unix socket path in `socket`. */
    host: 'string=127.0.0.1',
    /** clamd's TCP port. */
    port: 'int=3310',
    /** clamd's unix socket (`LocalSocket`); set, it is used instead of `host` and `port`. */
    socket: 'path?',
    /** One scan may take this long. */
    timeout: 'duration=30s',
    /** clamd's `StreamMaxLength` (25 MB by default); a larger message is not scanned (`result=skipped`). */
    max_size: 'bytes=25MB',
  },
} as const

export type ClamavConfig = Infer<typeof clamavConfigShape>

export type ScanResult =
  | { readonly result: 'clean' }
  | { readonly result: 'virus'; readonly name: string }
  | { readonly result: 'error'; readonly error: string }

const MAX_REPLY_BYTES = 64 * 1024

/**
 * clamd's INSTREAM command (clamd(8)): `zINSTREAM\0`, then chunks each prefixed by a 4-byte big-endian length, then a
 * zero length; the reply is `stream: OK`, `stream: <name> FOUND` or `<text> ERROR`, NUL-terminated.
 */
export function instream(
  target: { readonly host: string; readonly port: number } | { readonly path: string },
  body: ReadableStream<Uint8Array>,
  timeoutMs: number,
  signal?: Cancellable,
): Promise<ScanResult> {
  return new Promise((resolve) => {
    const socket = net.connect(target as net.NetConnectOpts)
    let reply = ''
    let done = false
    const abortable = signal as AbortSignal | undefined
    const finish = (r: ScanResult) => {
      if (done) return
      done = true
      clearTimeout(timer)
      abortable?.removeEventListener('abort', onAbort)
      socket.destroy()
      resolve(r)
    }
    const onAbort = () => finish({ result: 'error', error: 'aborted' })
    const timer = setTimeout(() => finish({ result: 'error', error: 'clamd timeout' }), timeoutMs)
    if (abortable?.aborted) onAbort()
    else abortable?.addEventListener('abort', onAbort, { once: true })
    // a destroyed socket never drains, so the wait ends on close too
    const writable = () =>
      new Promise<void>((resolve) => {
        const go = () => {
          socket.off('drain', go)
          socket.off('close', go)
          resolve()
        }
        socket.on('drain', go)
        socket.on('close', go)
      })
    socket.on('error', (err) => finish({ result: 'error', error: err.message }))
    socket.on('data', (d) => {
      if (reply.length + d.length > MAX_REPLY_BYTES) return finish({ result: 'error', error: 'clamd reply too large' })
      reply += d.toString('latin1')
    })
    socket.on('end', () => {
      const text = reply.replace(/\0$/, '').trim()
      const found = /^stream: (.+) FOUND$/.exec(text)
      if (found) finish({ result: 'virus', name: found[1] as string })
      else if (text === 'stream: OK') finish({ result: 'clean' })
      else finish({ result: 'error', error: text || 'no reply from clamd' })
    })
    socket.once('connect', async () => {
      socket.write('zINSTREAM\0')
      try {
        for await (const chunk of body) {
          const len = Buffer.alloc(4)
          len.writeUInt32BE(chunk.byteLength)
          if (!socket.write(Buffer.concat([len, chunk]))) await writable()
          if (done) return
        }
        socket.write(Buffer.alloc(4))
      } catch (err) {
        finish({ result: 'error', error: (err as Error).message })
      }
    })
  })
}

const defineCheck = defineCheckFor<SmtpHooks<MessageBody>, SmtpNeeds<MessageBody>>()

/**
 * ClamAV over clamd INSTREAM, as a check. Findings: `result` (`clean`, `virus`, `error`, `skipped`), `virus` (the
 * signature name or `''`). Defaults: `result=virus` → 554 5.7.1, `result=error` → 451 4.3.0 (mail is not accepted
 * unscanned; set `result=error = ignore` to let it through).
 */
export const clamavCheck = defineCheck<
  { result: ScanResult['result'] | 'skipped'; virus: string },
  'body',
  ClamavConfig,
  'data_post'
>({
  name: 'clamav',
  phase: 'data_post',
  needs: ['body'],
  config: { file: 'clamav.ini', schema: schema(clamavConfigShape) },
  defaults: {
    'result=virus': 'reject 554 5.7.1 Message contains a virus',
    'result=error': 'tempfail 451 4.3.0 Virus scan failed, try again later',
  },
  async run(ctx, { body }) {
    const cfg = ctx.config.main
    if (body.size > cfg.max_size) return { result: 'skipped', virus: '' }
    const target = cfg.socket ? { path: cfg.socket } : { host: cfg.host, port: cfg.port }
    const r = await instream(target, body.stream({ edited: false }), cfg.timeout, ctx.signal)
    if (r.result === 'error') ctx.log.warn(`clamd: ${r.error}`)
    return { result: r.result, virus: r.result === 'virus' ? r.name : '' }
  },
})
