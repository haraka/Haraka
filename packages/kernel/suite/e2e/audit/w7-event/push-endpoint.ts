import { createECDH, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { jmap, type Json, type User } from './support.ts'

const b64u = (b: Buffer): string => b.toString('base64url')

/**
 * A Web Push endpoint of the test's own: the server posts its notices to it as it would to a push service, and the
 * test reads them after decrypting them with the subscription's keys (RFC 8291, aes128gcm of RFC 8188).
 */
export interface Endpoint {
  readonly messages: Json[]
  /** The first message (not yet taken) that `match` accepts. */
  next(match?: (m: Json) => boolean, ms?: number): Promise<Json>
  close(): Promise<void>
}

export async function startEndpoint(
  user: User,
  types: string[] | null = null,
): Promise<Endpoint & { subscriptionId: string }> {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const auth = randomBytes(16)
  const messages: Json[] = []
  const waiting: (() => void)[] = []
  const taken = new Set<Json>()
  const decrypt = (body: Buffer): Json => {
    const salt = body.subarray(0, 16)
    const idLength = body[20] as number
    const asPublic = body.subarray(21, 21 + idLength)
    const sealed = body.subarray(21 + idLength)
    const secret = ecdh.computeSecret(asPublic)
    const key = Buffer.from(
      hkdfSync(
        'sha256',
        secret,
        auth,
        Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]),
        32,
      ),
    )
    const cek = Buffer.from(hkdfSync('sha256', key, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
    const nonce = Buffer.from(hkdfSync('sha256', key, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
    const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
    decipher.setAuthTag(sealed.subarray(-16))
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
    let end = plain.length - 1
    while (plain[end] === 0) end--
    return JSON.parse(plain.subarray(0, end).toString('utf8')) as Json
  }
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      try {
        messages.push(decrypt(Buffer.concat(chunks)))
        for (const w of waiting.splice(0)) w()
      } catch {
        // a body that is not ours stays unread
      }
      res.statusCode = 201
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const endpoint: Endpoint = {
    messages,
    async next(match = () => true, ms = 40_000) {
      const deadline = Date.now() + ms
      for (;;) {
        const found = messages.find((m) => !taken.has(m) && match(m))
        if (found) {
          taken.add(found)
          return found
        }
        const left = deadline - Date.now()
        if (left <= 0) throw new Error(`no push message in ${ms} ms; got ${JSON.stringify(messages)}`)
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, left)
          waiting.push(() => {
            clearTimeout(t)
            resolve()
          })
        })
      }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
  const [created] = await jmap(user, [
    [
      'PushSubscription/set',
      {
        create: {
          s: {
            deviceClientId: `w7-event-${port}`,
            url: `http://127.0.0.1:${port}/push`,
            keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) },
            types,
          },
        },
      },
    ],
  ])
  const id = (created as Json).created?.s?.id as string | undefined
  if (id === undefined) throw new Error(`no push subscription: ${JSON.stringify(created)}`)
  const verification = await endpoint.next((m) => m['@type'] === 'PushVerification')
  await jmap(user, [
    ['PushSubscription/set', { update: { [id]: { verificationCode: verification.verificationCode } } }],
  ])
  const close = endpoint.close
  return {
    ...endpoint,
    subscriptionId: id,
    close: async () => {
      await jmap(user, [['PushSubscription/set', { destroy: [id] }]]).catch(() => {})
      await close()
    },
  }
}
