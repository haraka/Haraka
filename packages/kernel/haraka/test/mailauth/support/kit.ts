import type {
  AnyPluginDefinition,
  BodyStreamOptions,
  HeaderEditor,
  HeaderField,
  HookTable,
  MessageBody,
  Transaction,
} from '#core'
import { transactionContext } from '#core'
import type { SmtpHooks } from 'haraka'
import { createTestKernel, type TestKernel } from '@haraka/testing'
import { envelopeAddress, parseHeaderBlock } from '#outbound'
import { zoneResolver, type Zone } from '../../../../../../conformance/outbound/fake-dns.ts'
import { dnsServiceRef } from '#core'

type H = SmtpHooks<MessageBody>

/** As the server's HeaderEditor: `get` returns this, and `remove(name, string)` compares it. */
const unfold = (raw: string) => raw.replace(/\r\n[ \t]/g, ' ').trim()

/** A received message in the core header/body shapes, with a working `remove` and `prepend`. */
export function messageBody(raw: string | Uint8Array): MessageBody & { serialize(): Buffer } {
  const bytes = Buffer.from(raw)
  const { fields: parsed, bodyStart } = parseHeaderBlock(bytes)
  let fields: HeaderField[] = parsed.map((f) => ({ name: f.name, raw: f.raw }))
  let body = bytes.subarray(bodyStart)
  const named = (name: string) => fields.filter((f) => f.name.toLowerCase() === name.toLowerCase())
  const headers: HeaderEditor = {
    get: (name) => named(name).map((f) => unfold(f.raw)),
    first: (name) => headers.get(name)[0],
    decoded: (name) => headers.get(name),
    has: (name) => named(name).length > 0,
    fields: () => fields,
    size: bodyStart,
    add: (name, value) => void fields.push({ name, raw: ` ${value}` }),
    prepend: (name, value) => void fields.unshift({ name, raw: ` ${value}` }),
    insert: (index, name, value) => void fields.splice(index, 0, { name, raw: ` ${value}` }),
    replace: (next) => {
      fields = [...next]
    },
    remove(name, match) {
      const before = fields.length
      fields = fields.filter(
        (f) =>
          f.name.toLowerCase() !== name.toLowerCase() ||
          (match !== undefined && !(typeof match === 'string' ? unfold(f.raw) === match : match.test(f.raw))),
      )
      return before - fields.length
    },
  }
  const headerBytes = () => Buffer.from(`${fields.map((f) => `${f.name}:${f.raw}\r\n`).join('')}\r\n`)
  const stream = (opts: BodyStreamOptions = {}) => {
    const src = opts.skipHeaders ? body : opts.edited === false ? bytes : Buffer.concat([headerBytes(), body])
    return new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(src)
        c.close()
      },
    })
  }
  return {
    size: bytes.length,
    complete: true,
    spooled: false,
    headers,
    stream,
    bytes: async () => Buffer.concat([headerBytes(), body]),
    replaceBody: (replacement) => {
      body = Buffer.from(replacement)
    },
    serialize: () => Buffer.concat([headerBytes(), body]),
  }
}

export interface Plugged {
  readonly definition: AnyPluginDefinition
  readonly config?: unknown
  readonly rules?: Readonly<Record<string, string>>
}

const authDefaults = { main: { strict: false, min_bits: 1024, me: 'mx.test' } }

/** The checks' and auth_results' `[skip]` defaults, which the test kit does not apply itself. */
const skipDefaults = { relaying: true, auth: true }
/** The config as the kernel takes it, with `[skip]` filled in as the server's loader would. */
const configOf = (p: Plugged): unknown => {
  if (p.config === undefined) return { ...authDefaults, skip: skipDefaults }
  const { skip, ...rest } = p.config as { skip?: object }
  return { ...rest, skip: { ...skipDefaults, ...skip } }
}

/** The real kernel with `mail` and `data_post` and the given checks, DNS from a zone. */
export function kit(zone: Zone, plugins: readonly Plugged[]) {
  const k: TestKernel<H> = createTestKernel<H>({
    hooks: {
      mail: { kind: 'decide', context: transactionContext((t) => k.sessionOf(t)) },
      data_post: { kind: 'decide', context: transactionContext((t) => k.sessionOf(t)) },
    } as unknown as HookTable<H>,
    plugins: plugins.map((p) => ({
      definition: p.definition,
      config: configOf(p),
      ...(p.rules && { rules: p.rules }),
    })),
    services: [{ ref: dnsServiceRef as never, impl: zoneResolver(zone) }],
  })
  return k
}

/** One SMTP transaction through `mail` and `data_post`. */
export async function deliver(
  k: ReturnType<typeof kit>,
  msg: {
    ip: string
    helo?: string
    from: string
    raw: string | Uint8Array
    rcpts?: string[]
    user?: string
    /** A relay ACL session (v3 `connection.relaying`); an authenticated session relays in the server. */
    relaying?: boolean
    /** The client address is private (RFC 1918, loopback, ...), as the server decides it. */
    isPrivate?: boolean
  },
): Promise<{
  txn: Transaction
  body: ReturnType<typeof messageBody>
  mail: unknown
  dataPost: Awaited<ReturnType<TestKernel<H>['kernel']['decide']>>
}> {
  const session = k.session({ ip: msg.ip, helo: msg.helo ?? 'client.test', relaying: msg.relaying })
  const txn = k.transaction(session)
  const body = messageBody(msg.raw)
  const from = envelopeAddress(msg.from)
  const rcpts = (msg.rcpts ?? []).map((r) => ({ address: envelopeAddress(r), params: {}, status: 'accepted' }))
  Object.assign(txn, { mailFrom: from, body, headers: body.headers, rcpts })
  if (msg.user) Object.assign(session, { auth: { username: msg.user } })
  if (msg.isPrivate) Object.assign(session, { remote: { ...session.remote, isPrivate: true } })
  const mail = await k.kernel.decide('mail', txn, from, {})
  const dataPost = await k.kernel.decide('data_post', txn)
  return { txn, body, mail, dataPost }
}
