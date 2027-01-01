import { createConfigLoader } from '@haraka/config/schema'
import { createLogger, type LogRecord } from 'haraka/core'
import type { ServiceContext } from 'haraka'
import { type ImageProxy, imageProxyRef } from '../../../src/webmail/image-proxy.ts'
import { webmailService } from '../../../src/webmail/service.ts'
import { serve } from './http.ts'
import { JmapFake, seed } from './jmap-fake.ts'

/** A 120×40 PNG, the remote image of the image tests. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAHgAAAAoCAIAAAC6iKlyAAADHElEQVR42u2ZXUxSYRjHnwMHgdBSEJ2WoqTTttqa4kXp2roozUxzzo9uaqTmVRemOXNrq9W66cO7pqPZqossMz+XOfNO0ynSN5MyFNMtDTTjACIcThcwYiiYtjbZnt8Nh+c9e/7vfjvvs8Mg1EcOA/L/YaECFI2iERSNolE0gqJRNIKiUTSKRlA0ikY2CrnuHcldPRbNOBAEi8+fa7hrfv/OVQEAAOPQ64XWluTul8bhodnrV53F6Nq67RmHxnOyACA0MyssL5+x2QgOZ6Ht+VJfb0h6hjC/AAC27d1n/vgBABY72qNrar16Oq+T2ro0+ScAwF9Edk7oseNA07SJ+l5/26b/EZCiGbtdV10JANx46c7aOm1Fmbvy5x6bjbsrBlgscDiAIIKiohmbDQAEsrTQrOzpmiqaotjBwTHXbtgNeuPggHFwwCnR3SfqQrVXT+9t+IpISQ1Jz9BVnmfsdlHxqaiqi9OXagJ7dFinJslwsa/V5YnP/KRkAODtTrBOap1FUWHxnKKBpigAoClqTtEoKirZ9F59Regf3mfsdgBY7OxwWK3AYgW2aEGqzPRW5WuVUioFsjQAEMhklHLUWeTGSpYnJjxMfeFK4ja917UjJHHLWpd0h8U8c+UyOBwBOToIkpTcqidIMigmVlsud1ecq/NNCotaDQCmsdGw3Dz9oweC/SmLnR0+ehHAMH5SvHp6sXYEm+38FBYUhhw4SAqFX8+eCewZLSoq2XE009D8ePWMBgDaaASG4YgjAMBhNrumjW6Kl5BoUX9yfuUlJFp1U/5T/LBmxMrsDE8qtWg0C60tS709ic3PAv71zqQa4yft8Xe0R0fE8lKTasxdMbQ8iSyvYAkEAMAODo4sO2d42vwv210d8fNFd/hpOUGSABCWe5LZknPjr55oNyvfprnxUiAIz2NuUavnmxQuCyPDEfJSbUWZx2FXcsLFkpt3XK937W2mN6p1R4dnT2/RqyKW+l9xYyXSxns2g+FXfx/Q9NYUTeC/4PjLEEUjKBpFo2gERaNoBEWjaBSNoGgUjaBoFI2iERSNopEN8hugE3Q1PsjjiQAAAABJRU5ErkJggg==',
  'base64',
)

export interface DevServer {
  readonly url: string
  /** The current fake; `POST /__test/reset` replaces it. */
  readonly fake: () => JmapFake
  readonly logs: LogRecord[]
  close(): Promise<void>
}

export interface DevServerOptions {
  readonly port?: number
  readonly count?: number
  readonly webmail?: Record<string, unknown>
  readonly assets?: string
  /** Serve `/__test/*` controls (Playwright only). */
  readonly testHooks?: boolean
}

/**
 * The webmail service and the fake JMAP + auth server behind one listener, as the suite's shared HTTP listener
 * will mount them. Playwright runs against this until `npm run dev:suite` serves the real JMAP.
 */
export async function devServer(opts: DevServerOptions = {}): Promise<DevServer> {
  const logs: LogRecord[] = []
  const log = createLogger({ sinks: [{ format: 'json', write: (r) => void logs.push(r) }] }, { scope: 'boot' })
  const config = createConfigLoader(
    {
      kind: 'objects',
      // no admin UI behind the fake: no probe for it
      objects: {
        webmail: {
          main: { admin_url: '', ...(opts.assets ? { assets: opts.assets } : {}), ...opts.webmail },
          // the e2e image server is this listener
          images: { allow: ['127.0.0.0/8'] },
        },
      },
      env: false,
    },
    log,
  )
  // what a test moved the server's snooze clock on by (`/__test/clock`)
  let skew = 0
  const fresh = (count: number, files = true, defaultLanguage?: string, calendar = false, snooze = false): JmapFake => {
    const f = new JmapFake({
      ...(files ? {} : { files: false as const }),
      ...(calendar ? { calendar } : {}),
      ...(snooze ? { snooze } : {}),
      imageProxy: images,
      ...(defaultLanguage ? { defaultLanguage } : {}),
      users: [
        { username: 'alice@example.com', password: 'alice-password', name: 'Alice Example' },
        { username: 'bob@example.net', password: 'bob-password', name: 'Bob Builder' },
        { username: 'carol@example.org', password: 'carol-password', name: 'Carol Danvers', totp: '123456' },
        { username: 'dave@example.net', password: 'dave-password', name: 'Dave Lister', filesQuota: 2 * 1024 * 1024 },
      ],
    })
    seed(f, 'alice@example.com', count, Date.parse('2026-11-28T12:00:00Z'))
    skew = 0
    f.account().now = () => Date.now() + skew
    return f
  }
  const ctx = { config, log, services: undefined, kernel: undefined, signal: undefined } as unknown as ServiceContext
  const service = await webmailService()(ctx)
  await service.start?.()
  const images = service.provides?.find((p) => p.ref === imageProxyRef)?.impl as ImageProxy
  let fake = fresh(opts.count ?? 60)
  const mount = service.http?.[0]
  if (mount === undefined) throw new Error('no mount')
  const server = await serve(async (req, signal) => {
    const path = new URL(req.url).pathname
    if (path === mount.prefix || path.startsWith(`${mount.prefix}/`)) return mount.handle(req, signal)
    if (path === '/') return new Response(null, { status: 302, headers: { location: `${mount.prefix}/` } })
    if (opts.testHooks && path.startsWith('/__test/')) return testHook(path, req)
    return fake.handle(req)
  }, opts.port ?? 0)
  let pixelFetches = 0
  let delivered = 0
  // Test-only controls for the Playwright run: reset the mailbox, deliver a message, read the outbox.
  async function testHook(path: string, req: Request): Promise<Response> {
    if (path === '/__test/reset') {
      const { count, files, defaultLanguage, calendar, snooze, quotaPercent, labels } = (await req.json()) as {
        count?: number
        files?: boolean
        defaultLanguage?: string
        calendar?: boolean
        snooze?: boolean
        /** The share of the mail storage limit the mailbox uses; `false` leaves quotas out. */
        quotaPercent?: number | false
        /** The account's label definitions by slug. */
        labels?: Record<string, unknown>
      }
      fake.close()
      fake = fresh(count ?? opts.count ?? 60, files, defaultLanguage, calendar, snooze)
      if (labels !== undefined) fake.account().webmail = { ...fake.account().webmail, labels }
      if (quotaPercent === false) fake.quota = false
      else if (quotaPercent !== undefined) {
        const used = [...fake.account().emails.values()].reduce((n, e) => n + e.size, 0)
        fake.quota = Math.ceil((used * 100) / quotaPercent)
      }
      return Response.json({ ok: true })
    }
    if (path === '/__test/deliver') {
      const { subject, from, fromEmail, html, text, read, at, authResults, received, inReplyTo } =
        (await req.json()) as {
          subject: string
          text?: string
          /** Arrives with `$seen`. */
          read?: boolean
          /** The receivedAt and sentAt, an ISO time; messages of a conversation show in this order. */
          at?: string
          /** The Message-ID of a message this one answers: it joins that message's conversation. */
          inReplyTo?: string
          from?: string
          fromEmail?: string
          html?: string
          authResults?: string[]
          received?: string[]
        }
      const when = at ?? new Date().toISOString()
      const e = fake.deliver('alice@example.com', {
        keywords: read ? { $seen: true } : {},
        receivedAt: when,
        sentAt: when,
        // Two deliveries in one millisecond must not share an id: one would join the other's conversation.
        messageId: [`${Date.now()}.${++delivered}@push.example`],
        inReplyTo: inReplyTo === undefined ? null : [inReplyTo],
        references: inReplyTo === undefined ? null : [inReplyTo],
        from: [{ name: from ?? 'Pusher', email: fromEmail ?? 'push@example.net' }],
        to: [{ name: null, email: 'alice@example.com' }],
        cc: [],
        bcc: [],
        replyTo: null,
        subject,
        text: html === undefined ? (text ?? 'pushed body') : null,
        html: html ?? null,
        attachments: [],
        ...(authResults ? { authResults } : {}),
        ...(received ? { received } : {}),
      })
      return Response.json({ id: e.id })
    }
    // Moves the snooze clock on, then wakes what is due (the server's waker, run on demand).
    if (path === '/__test/wake') {
      const { advanceMs } = (await req.json()) as { advanceMs?: number }
      skew += advanceMs ?? 0
      return Response.json({ woken: fake.wake() })
    }
    if (path === '/__test/pixel.png') {
      pixelFetches += 1
      return new Response(PIXEL, { headers: { 'content-type': 'image/png' } })
    }
    if (path === '/__test/pixel-fetches') return Response.json({ count: pixelFetches })
    if (path === '/__test/state') {
      const a = fake.account()
      return Response.json({
        outbox: fake.outbox,
        pushStreams: fake.openStreams,
        vacation: a.vacation,
        webmailSettings: a.webmail,
        identities: [...a.identities.values()],
        emails: [...a.emails.values()].map((e) => ({
          id: e.id,
          messageId: e.messageId[0],
          subject: e.subject,
          mailboxes: Object.keys(e.mailboxIds).map((m) => a.mailboxes.get(m)?.name),
          keywords: e.keywords,
          attachments: e.attachments.map((x) => x.name),
          text: e.text,
          html: e.html,
        })),
      })
    }
    return new Response('not found', { status: 404 })
  }

  return {
    url: server.url,
    fake: () => fake,
    logs,
    close: async () => {
      fake.close()
      await server.close()
      await config.close()
    },
  }
}

if (import.meta.main) {
  const arg = (name: string, fallback: number): number => {
    const i = process.argv.indexOf(`--${name}`)
    return i === -1 ? fallback : Number(process.argv[i + 1])
  }
  const s = await devServer({
    port: arg('port', 26080),
    count: arg('count', 200),
    testHooks: process.argv.includes('--test-hooks'),
  })
  process.stdout.write(`webmail dev server on ${s.url}/webmail/ (alice@example.com / alice-password)\n`)
}
