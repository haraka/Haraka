import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, describe, it } from 'node:test'
import { createCredentialProvider, createS3Client } from 'haraka/blob-s3'

interface Fake {
  readonly url: string
  close(): Promise<void>
}

const servers: Fake[] = []
after(async () => {
  for (const s of servers) await s.close()
})

async function listen(handler: http.RequestListener): Promise<Fake> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const fake = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
  servers.push(fake)
  return fake
}

const TOKEN = 'imds-token-1'

/** The instance metadata service, IMDSv2 only: a read without the session token is a 401. */
async function imds(next: () => { key: string; expiresInMs: number }) {
  const log: string[] = []
  const fake = await listen((req, res) => {
    log.push(`${req.method} ${req.url}`)
    if (req.method === 'PUT' && req.url === '/latest/api/token') {
      if (req.headers['x-aws-ec2-metadata-token-ttl-seconds'] !== '21600') return void res.writeHead(400).end()
      return void res.writeHead(200).end(TOKEN)
    }
    if (req.headers['x-aws-ec2-metadata-token'] !== TOKEN) return void res.writeHead(401).end()
    if (req.url === '/latest/meta-data/iam/security-credentials/')
      return void res.writeHead(200).end('backup-role\nother\n')
    if (req.url === '/latest/meta-data/iam/security-credentials/backup-role') {
      const { key, expiresInMs } = next()
      return void res.writeHead(200).end(
        JSON.stringify({
          Code: 'Success',
          AccessKeyId: key,
          SecretAccessKey: `secret-of-${key}`,
          Token: `token-of-${key}`,
          Expiration: new Date(Date.now() + expiresInMs).toISOString(),
        }),
      )
    }
    res.writeHead(404).end()
  })
  return {
    ...fake,
    log,
    fetches: () => log.filter((l) => l === 'GET /latest/meta-data/iam/security-credentials/backup-role').length,
  }
}

/** S3 that answers 200 to every key but the ones it is told are expired; records the key of each request. */
async function s3(o: { expired?: ReadonlySet<string>; status?: number } = {}) {
  const seen: { key: string; token: string | undefined }[] = []
  const fake = await listen((req, res) => {
    const key = /Credential=([^/]+)\//.exec(String(req.headers.authorization))?.[1] ?? ''
    seen.push({ key, token: req.headers['x-amz-security-token'] as string | undefined })
    req.resume()
    if (o.expired?.has(key))
      return void res
        .writeHead(o.status ?? 400, { 'content-type': 'application/xml' })
        .end('<Error><Code>ExpiredToken</Code></Error>')
    res.writeHead(200).end('ok')
  })
  return { ...fake, seen }
}

const clientOf = (endpoint: string, extra: Record<string, unknown> = {}) =>
  createS3Client({ endpoint, bucket: 'b', forcePathStyle: true, ...extra })

const put = async (client: ReturnType<typeof createS3Client>) => {
  const res = await client.request('PUT', 'k', { body: Buffer.from('x') })
  await res.body?.cancel()
}

describe('S3 credentials: the order of the sources', () => {
  it('uses the keys of the config before the environment and the instance role', async () => {
    const meta = await imds(() => ({ key: 'ROLEKEY', expiresInMs: 3_600_000 }))
    const store = await s3()
    const env = {
      AWS_ACCESS_KEY_ID: 'ENVKEY',
      AWS_SECRET_ACCESS_KEY: 'envsecret',
      AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url,
    }
    await put(clientOf(store.url, { accessKeyId: 'CONFIGKEY', secretAccessKey: 'configsecret', env }))
    assert.deepEqual(store.seen, [{ key: 'CONFIGKEY', token: undefined }])
    assert.deepEqual(meta.log, [])
  })

  it('uses the environment before the instance role, with its session token', async () => {
    const meta = await imds(() => ({ key: 'ROLEKEY', expiresInMs: 3_600_000 }))
    const store = await s3()
    const env = {
      AWS_ACCESS_KEY_ID: 'ENVKEY',
      AWS_SECRET_ACCESS_KEY: 'envsecret',
      AWS_SESSION_TOKEN: 'envtoken',
      AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url,
    }
    await put(clientOf(store.url, { env }))
    assert.deepEqual(store.seen, [{ key: 'ENVKEY', token: 'envtoken' }])
    assert.deepEqual(meta.log, [])
  })

  it('falls back to the instance role through IMDSv2: token first, then the role, then its keys', async () => {
    const meta = await imds(() => ({ key: 'ROLEKEY', expiresInMs: 3_600_000 }))
    const store = await s3()
    await put(clientOf(store.url, { env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url } }))
    assert.deepEqual(meta.log, [
      'PUT /latest/api/token',
      'GET /latest/meta-data/iam/security-credentials/',
      'GET /latest/meta-data/iam/security-credentials/backup-role',
    ])
    assert.deepEqual(store.seen, [{ key: 'ROLEKEY', token: 'token-of-ROLEKEY' }])
    await put(clientOf(store.url, { env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: `${meta.url}/` } }))
    assert.equal(meta.fetches(), 2, 'a trailing slash on the endpoint is no different')
  })

  it('treats half a pair of keys as no keys', async () => {
    const meta = await imds(() => ({ key: 'ROLEKEY', expiresInMs: 3_600_000 }))
    const store = await s3()
    const env = { AWS_ACCESS_KEY_ID: 'ENVKEY', AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url }
    await put(clientOf(store.url, { accessKeyId: 'CONFIGKEY', env }))
    assert.deepEqual(
      store.seen.map((s) => s.key),
      ['ROLEKEY'],
    )
  })
})

describe('S3 credentials: the instance role', () => {
  it('keeps the keys until under five minutes are left, then fetches new ones', async () => {
    let n = 0
    const meta = await imds(() => ({ key: `KEY${++n}`, expiresInMs: n === 1 ? 4 * 60_000 : 3_600_000 }))
    const provider = createCredentialProvider({ env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url } })
    assert.equal((await provider.get()).accessKeyId, 'KEY1')
    assert.equal((await provider.get()).accessKeyId, 'KEY2', 'KEY1 had 4 minutes left')
    assert.equal((await provider.get()).accessKeyId, 'KEY2')
    assert.equal((await provider.get()).accessKeyId, 'KEY2')
    assert.equal(meta.fetches(), 2)
  })

  it('shares one fetch between callers that wait for it', async () => {
    const meta = await imds(() => ({ key: 'ROLEKEY', expiresInMs: 3_600_000 }))
    const provider = createCredentialProvider({ env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url } })
    const all = await Promise.all(Array.from({ length: 12 }, () => provider.get()))
    assert.equal(new Set(all.map((c) => c.accessKeyId)).size, 1)
    assert.equal(meta.log.filter((l) => l === 'PUT /latest/api/token').length, 1)
    assert.equal(meta.fetches(), 1)
  })

  it('keeps using keys that have not expired when the early fetch fails', async () => {
    let up = true
    const meta = await imds(() => ({ key: 'KEY1', expiresInMs: 4 * 60_000 }))
    const flaky = await listen((req, res) => {
      if (!up) return void res.writeHead(500).end()
      const forward = http.request(`${meta.url}${req.url}`, { method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode ?? 500)
        r.pipe(res)
      })
      req.pipe(forward)
    })
    const provider = createCredentialProvider({ env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: flaky.url } })
    assert.equal((await provider.get()).accessKeyId, 'KEY1')
    up = false
    assert.equal((await provider.get()).accessKeyId, 'KEY1')
  })

  it('names every source it tried when none gives keys', async () => {
    const dead = await listen((_req, res) => void res.writeHead(404).end())
    const store = await s3()
    await assert.rejects(
      put(clientOf(store.url, { env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: dead.url } })),
      (err: Error) =>
        err.message.includes('no S3 credentials') &&
        err.message.includes('store.ini [s3] access_key_id and secret_access_key') &&
        err.message.includes('AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY') &&
        err.message.includes(`EC2 instance role at ${dead.url}`) &&
        err.message.includes('PUT /latest/api/token: 404'),
    )
    assert.deepEqual(store.seen, [], 'nothing was sent to S3')
    await dead.close()
    await assert.rejects(
      put(clientOf(store.url, { env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: dead.url } })),
      /no S3 credentials.*EC2 instance role at http:\/\/127\.0\.0\.1:\d+ \(/,
    )
  })

  it('gives up on a metadata service that does not answer', async () => {
    const mute = await listen(() => undefined)
    const provider = createCredentialProvider({
      env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: mute.url },
      imdsTimeoutMs: 100,
    })
    await assert.rejects(provider.get(), /no S3 credentials.*EC2 instance role/)
  })

  it('fails on a role without keys, and on an instance without a role', async () => {
    const empty = await listen((req, res) => {
      if (req.method === 'PUT') return void res.writeHead(200).end(TOKEN)
      res.writeHead(200).end(req.url?.endsWith('/') ? '' : '{}')
    })
    await assert.rejects(
      createCredentialProvider({ env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: empty.url } }).get(),
      /the instance has no role/,
    )
    const noKeys = await listen((req, res) => {
      if (req.method === 'PUT') return void res.writeHead(200).end(TOKEN)
      res.writeHead(200).end(req.url?.endsWith('/') ? 'r' : '{}')
    })
    await assert.rejects(
      createCredentialProvider({ env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: noKeys.url } }).get(),
      /the role r returned no keys/,
    )
  })
})

describe('S3 credentials: the corners of the chain', () => {
  it('takes the environment keys without a session token', async () => {
    const provider = createCredentialProvider({ env: { AWS_ACCESS_KEY_ID: 'K', AWS_SECRET_ACCESS_KEY: 's' } })
    assert.deepEqual(await provider.get(), { accessKeyId: 'K', secretAccessKey: 's' })
  })

  it('reads the metadata service at 169.254.169.254 unless told otherwise', async () => {
    const urls: string[] = []
    const provider = createCredentialProvider({
      env: {},
      fetch: async (url) => {
        urls.push(String(url))
        return new Response('', { status: 404 })
      },
    })
    await assert.rejects(provider.get(), /http:\/\/169\.254\.169\.254 \(PUT \/latest\/api\/token: 404\)/)
    assert.deepEqual(urls, ['http://169.254.169.254/latest/api/token'])
  })

  it('keeps keys with no expiry and no session token for good', async () => {
    const meta = await listen((req, res) => {
      if (req.method === 'PUT') return void res.writeHead(200).end(TOKEN)
      res.writeHead(200).end(req.url?.endsWith('/') ? 'r' : JSON.stringify({ AccessKeyId: 'K', SecretAccessKey: 's' }))
    })
    const provider = createCredentialProvider({ env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url } })
    assert.deepEqual(await provider.get(), { accessKeyId: 'K', secretAccessKey: 's' })
    assert.deepEqual(await provider.get(), { accessKeyId: 'K', secretAccessKey: 's' })
  })

  it('stops at a signal that is aborted, whatever the metadata service says', async () => {
    const meta = await imds(() => ({ key: 'ROLEKEY', expiresInMs: 3_600_000 }))
    const provider = createCredentialProvider({ env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url } })
    const stop = AbortSignal.abort(new Error('stopped'))
    await assert.rejects(provider.get(stop), /stopped/)
    const first = await provider.get()
    await assert.rejects(provider.refresh(first, stop), /stopped/)
    assert.equal(meta.log.length, 3, 'only the get that was not aborted reached the metadata service')
  })

  it('hands every caller the keys the first refresh fetched, and names the sources when a refresh fails', async () => {
    let n = 0
    let up = true
    const meta = await imds(() => ({ key: `KEY${++n}`, expiresInMs: 3_600_000 }))
    const flaky = await listen((req, res) => {
      if (!up) return void res.writeHead(500).end()
      const forward = http.request(`${meta.url}${req.url}`, { method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode ?? 500)
        r.pipe(res)
      })
      req.pipe(forward)
    })
    const provider = createCredentialProvider({ env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: flaky.url } })
    const stale = await provider.get()
    assert.equal((await provider.refresh(stale))?.accessKeyId, 'KEY2')
    assert.equal((await provider.refresh(stale))?.accessKeyId, 'KEY2', 'the second caller does not fetch again')
    assert.equal(meta.fetches(), 2)
    up = false
    const current = await provider.get()
    await assert.rejects(provider.refresh(current), /no S3 credentials.*EC2 instance role/)
  })
})

describe('S3 credentials: keys that expired', () => {
  it('fetches new keys once and sends the request again when S3 says ExpiredToken', async () => {
    let n = 0
    const meta = await imds(() => ({ key: `KEY${++n}`, expiresInMs: 3_600_000 }))
    const store = await s3({ expired: new Set(['KEY1']) })
    await put(clientOf(store.url, { env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url } }))
    assert.deepEqual(
      store.seen.map((s) => s.key),
      ['KEY1', 'KEY2'],
    )
    assert.equal(meta.fetches(), 2)
  })

  it('does the same on a plain 403, and gives up after one retry', async () => {
    let n = 0
    const meta = await imds(() => ({ key: `KEY${++n}`, expiresInMs: 3_600_000 }))
    const denied = await listen((req, res) => {
      req.resume()
      res.writeHead(403, { 'content-type': 'application/xml' }).end('<Error><Code>AccessDenied</Code></Error>')
    })
    await assert.rejects(
      put(clientOf(denied.url, { env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url } })),
      /403 AccessDenied/,
    )
    assert.equal(meta.fetches(), 2, 'one first fetch and one refresh, no more')
  })

  it('does not retry keys that cannot be fetched again', async () => {
    const store = await s3({ expired: new Set(['CONFIGKEY']) })
    await assert.rejects(
      put(clientOf(store.url, { accessKeyId: 'CONFIGKEY', secretAccessKey: 's' })),
      /400 ExpiredToken/,
    )
    assert.equal(store.seen.length, 1)
  })

  it('shares the refresh of requests that failed together', async () => {
    let n = 0
    const meta = await imds(() => ({ key: `KEY${++n}`, expiresInMs: 3_600_000 }))
    const store = await s3({ expired: new Set(['KEY1']) })
    const client = clientOf(store.url, { env: { AWS_EC2_METADATA_SERVICE_ENDPOINT: meta.url } })
    const both = await Promise.all(Array.from({ length: 6 }, () => put(client).then(() => 'ok')))
    assert.deepEqual(new Set(both), new Set(['ok']))
    assert.equal(meta.fetches(), 2, 'six requests failed with KEY1 and shared one refresh')
  })
})
