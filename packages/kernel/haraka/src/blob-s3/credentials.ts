import type { Cancellable } from '#core'
import { StoreError } from '#core/blob'

export interface S3Credentials {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
  /** Epoch ms; absent for keys that do not expire. */
  readonly expiresAt?: number
}

/** Where the signing keys of an S3 client come from, and how to get fresh ones. */
export interface CredentialProvider {
  get(signal?: Cancellable): Promise<S3Credentials>
  /** Fetches new keys after the server refused these as expired; resolves to null when there is nothing new to get. */
  refresh(stale: S3Credentials, signal?: Cancellable): Promise<S3Credentials | null>
}

export interface CredentialOptions {
  /** Keys from the config: they win over every other source. */
  readonly explicit?: {
    readonly accessKeyId?: string | null
    readonly secretAccessKey?: string | null
    readonly sessionToken?: string | null
  }
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof fetch
  readonly now?: () => number
  /** Longest wait for one answer of the metadata service; default 2 s. */
  readonly imdsTimeoutMs?: number
}

const DEFAULT_IMDS = 'http://169.254.169.254'
const TOKEN_TTL_SECONDS = '21600'
/** Keys are fetched again when less than this is left of them. */
const REFRESH_BEFORE_MS = 5 * 60_000

const text = (s: string | null | undefined) => (s === undefined || s === null || s === '' ? undefined : s)

function fixed(creds: S3Credentials): CredentialProvider {
  return { get: async () => creds, refresh: async () => null }
}

/**
 * Explicit keys, else `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` (and `AWS_SESSION_TOKEN`), else the role of the EC2
 * instance through IMDSv2 (`AWS_EC2_METADATA_SERVICE_ENDPOINT` moves the service). Nothing is read before the first
 * `get`. Instance keys are cached, fetched again when under five minutes are left, and one fetch serves every caller
 * waiting for it.
 */
export function createCredentialProvider(o: CredentialOptions = {}): CredentialProvider {
  const env = o.env ?? process.env
  const now = o.now ?? Date.now
  const request = o.fetch ?? fetch
  const explicitId = text(o.explicit?.accessKeyId)
  const explicitSecret = text(o.explicit?.secretAccessKey)
  if (explicitId && explicitSecret)
    return fixed({
      accessKeyId: explicitId,
      secretAccessKey: explicitSecret,
      ...(text(o.explicit?.sessionToken) ? { sessionToken: text(o.explicit?.sessionToken) as string } : {}),
    })
  const envId = text(env.AWS_ACCESS_KEY_ID)
  const envSecret = text(env.AWS_SECRET_ACCESS_KEY)
  if (envId && envSecret)
    return fixed({
      accessKeyId: envId,
      secretAccessKey: envSecret,
      ...(text(env.AWS_SESSION_TOKEN) ? { sessionToken: text(env.AWS_SESSION_TOKEN) as string } : {}),
    })

  let base = text(env.AWS_EC2_METADATA_SERVICE_ENDPOINT) ?? DEFAULT_IMDS
  while (base.endsWith('/')) base = base.slice(0, -1)
  const timeout = o.imdsTimeoutMs ?? 2000
  let cached: S3Credentials | undefined
  let inflight: Promise<S3Credentials> | undefined

  async function imds(path: string, init: RequestInit & { method: string }, signal: Cancellable): Promise<string> {
    const res = await request(`${base}${path}`, {
      ...init,
      signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
    })
    if (!res.ok) throw new Error(`${init.method} ${path}: ${res.status}`)
    return (await res.text()).trim()
  }

  async function fromInstanceRole(signal: Cancellable): Promise<S3Credentials> {
    const token = await imds(
      '/latest/api/token',
      { method: 'PUT', headers: { 'x-aws-ec2-metadata-token-ttl-seconds': TOKEN_TTL_SECONDS } },
      signal,
    )
    const init = { method: 'GET', headers: { 'x-aws-ec2-metadata-token': token } }
    const roles = await imds('/latest/meta-data/iam/security-credentials/', init, signal)
    const role = roles.split('\n')[0]?.trim()
    if (!role) throw new Error('the instance has no role')
    const body = JSON.parse(
      await imds(`/latest/meta-data/iam/security-credentials/${encodeURIComponent(role)}`, init, signal),
    ) as {
      AccessKeyId?: string
      SecretAccessKey?: string
      Token?: string
      Expiration?: string
    }
    if (!body.AccessKeyId || !body.SecretAccessKey) throw new Error(`the role ${role} returned no keys`)
    const expires = Date.parse(body.Expiration ?? '')
    return {
      accessKeyId: body.AccessKeyId,
      secretAccessKey: body.SecretAccessKey,
      ...(body.Token ? { sessionToken: body.Token } : {}),
      ...(Number.isNaN(expires) ? {} : { expiresAt: expires }),
    }
  }

  const usable = (c: S3Credentials) => c.expiresAt === undefined || c.expiresAt - now() > REFRESH_BEFORE_MS

  function load(signal: Cancellable): Promise<S3Credentials> {
    inflight ??= fromInstanceRole(signal)
      .then((c) => {
        cached = c
        return c
      })
      .finally(() => {
        inflight = undefined
      })
    return inflight
  }

  const none = (err: unknown) =>
    new StoreError(
      'BLOB_IO',
      `no S3 credentials: tried the keys in the config (store.ini [s3] access_key_id and secret_access_key: not set), ` +
        `the environment (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY: not set), and the EC2 instance role at ${base} ` +
        `(${(err as Error).message})`,
      { cause: err },
    )

  return {
    async get(signal) {
      if (cached && usable(cached)) return cached
      try {
        return await load(signal)
      } catch (err) {
        signal?.throwIfAborted()
        // fetching early failed: the keys in hand serve until they expire
        if (cached && (cached.expiresAt === undefined || cached.expiresAt > now())) return cached
        throw none(err)
      }
    },
    async refresh(stale, signal) {
      if (cached && cached !== stale) return cached
      try {
        return await load(signal)
      } catch (err) {
        signal?.throwIfAborted()
        throw none(err)
      }
    },
  }
}
