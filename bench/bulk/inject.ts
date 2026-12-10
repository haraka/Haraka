import { parseArgs } from 'node:util'
import { recipient, type Scenario, SENDER, scenario } from './profile.ts'

export type Server = 'v4' | 'kumomta'

/** The same campaign message for both: a Handlebars subject and text body with the recipient's name, about 2 KB. */
export const SUBJECT = 'December offers for {{name}}'
export const TEXT = `Hello {{name}},\n\n${'Our December catalogue has arrived, with offers on everything you asked about.\n'.repeat(26)}`

/** One injection request for `rcpts` in each server's HTTP injection API. */
export function payload(server: Server, rcpts: readonly string[]): unknown {
  const name = (email: string) => email.slice(0, email.indexOf('@'))
  if (server === 'kumomta') {
    return {
      envelope_sender: SENDER.envelope,
      content: { from: { email: SENDER.from, name: 'Bench News' }, subject: SUBJECT, text_body: TEXT },
      recipients: rcpts.map((email) => ({ email, name: name(email) })),
      template_dialect: 'Handlebars',
    }
  }
  return {
    envelope_from: SENDER.envelope,
    content: { from: { email: SENDER.from, name: 'Bench News' }, subject: SUBJECT, text: TEXT },
    recipients: rcpts.map((email) => ({ email, substitutions: { name: name(email) } })),
    template_dialect: 'handlebars',
  }
}

/** Recipients a response says were queued. */
export function queued(server: Server, body: unknown): number {
  const b = body as { success_count?: number; queued?: number }
  return (server === 'kumomta' ? b.success_count : b.queued) ?? 0
}

/** The recipients a response did not queue, as `status: error` lines (KumoMTA reports only its errors). */
export function refusals(server: Server, body: unknown): string[] {
  if (server === 'kumomta') return (body as { errors: unknown[] }).errors.map((e) => `failed: ${String(e)}`)
  const { recipients } = body as { recipients: { status: string; reason?: string; error?: string }[] }
  return recipients.filter((r) => r.status !== 'queued').map((r) => `${r.status}: ${r.error ?? r.reason}`)
}

export interface InjectResult {
  readonly recipients: number
  readonly queued: number
  readonly retries: number
  readonly errors: readonly string[]
  /** Recipients a 200 response did not queue: how many, and the first few reasons. */
  readonly refused: number
  readonly refusals: readonly string[]
  /** Epoch ms of the first request and after the last response. */
  readonly start: number
  readonly end: number
  readonly per_s: number
}

/**
 * Injects recipients `from` to `from + count` of a scenario in batches of `batch`, `concurrency` requests at a time.
 * A 429 or 503 is retried after 100 ms; any other failure is recorded and the batch dropped.
 */
export async function inject(o: {
  readonly server: Server
  readonly url: string
  readonly token?: string
  readonly scenario: Scenario
  readonly from?: number
  readonly count?: number
  readonly batch: number
  readonly concurrency: number
}): Promise<InjectResult> {
  const from = o.from ?? 0
  const end = from + (o.count ?? o.scenario.recipients)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (o.token) headers.authorization = `Bearer ${o.token}`
  let next = from
  let done = 0
  let retries = 0
  const errors: string[] = []
  const refused: string[] = []
  const start = Date.now()
  const worker = async () => {
    while (next < end) {
      const first = next
      next = Math.min(end, next + o.batch)
      const rcpts = Array.from({ length: next - first }, (_, k) => recipient(o.scenario, first + k))
      const body = JSON.stringify(payload(o.server, rcpts))
      for (;;) {
        const res = await fetch(o.url, { method: 'POST', headers, body }).catch((err: Error) => err)
        if (!(res instanceof Error) && (res.status === 429 || res.status === 503)) {
          await res.body?.cancel()
          retries++
          await new Promise((r) => setTimeout(r, 100))
          continue
        }
        if (res instanceof Error) errors.push(res.message)
        else if (!res.ok) errors.push(`${res.status} ${await res.text()}`)
        else {
          const body = await res.json()
          done += queued(o.server, body)
          refused.push(...refusals(o.server, body))
        }
        break
      }
    }
  }
  await Promise.all(Array.from({ length: o.concurrency }, worker))
  const stop = Date.now()
  return {
    recipients: end - from,
    queued: done,
    retries,
    errors: errors.slice(0, 10),
    refused: refused.length,
    refusals: refused.slice(0, 10),
    start,
    end: stop,
    per_s: done / ((stop - start) / 1000),
  }
}

/**
 * `node bench/bulk/inject.ts --server v4|kumomta --url http://host:8080/api/v1/inject --scenario campaign-shaped
 * [--token t] [--recipients n] [--from 0] [--count n] [--batch 1000] [--concurrency 8]`: prints the result as JSON.
 */
export async function main(argv: string[], out: { write(t: string): unknown } = process.stdout): Promise<InjectResult> {
  const { values } = parseArgs({
    args: argv,
    options: {
      server: { type: 'string', default: 'v4' },
      url: { type: 'string', default: '' },
      token: { type: 'string' },
      scenario: { type: 'string', default: 'campaign-shaped' },
      recipients: { type: 'string' },
      from: { type: 'string', default: '0' },
      count: { type: 'string' },
      batch: { type: 'string', default: '1000' },
      concurrency: { type: 'string', default: '8' },
    },
  })
  const r = await inject({
    server: values.server as Server,
    url: values.url,
    ...(values.token && { token: values.token }),
    scenario: scenario(values.scenario, Number(values.recipients) || undefined),
    from: Number(values.from),
    ...(values.count && { count: Number(values.count) }),
    batch: Number(values.batch),
    concurrency: Number(values.concurrency),
  })
  out.write(`${JSON.stringify(r)}\n`)
  return r
}

if (import.meta.main) await main(process.argv.slice(2))
