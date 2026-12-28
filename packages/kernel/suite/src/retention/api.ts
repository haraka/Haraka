import type { Cancellable, PrincipalId, TenantId } from 'haraka/core'
import {
  type ExportRecord,
  type Hold,
  type HoldScope,
  InvalidInput,
  parsePolicyFields,
  parseReason,
  parseScope,
  parseSelector,
  type Policy,
  type PolicyScope,
  type RunStarted,
  type RunState,
  sameScope,
  sameSelector,
} from './model.ts'
import type { HoldGuard } from './hold.ts'
import { type ArchiveStore, checkKey, listAll, segment } from './archive.ts'
import { exportBase } from './export.ts'
import { newId, type RetentionState } from './state.ts'
import { tarStream } from './tar.ts'

/** A principal as the API names it: by id, login or address. */
export interface PrincipalRef {
  readonly id: PrincipalId
  readonly name: string
  readonly tenant: TenantId | null
  readonly account: string | null
}

export interface RetentionApi {
  readonly state: RetentionState
  /** Where exports are kept. */
  readonly archive: ArchiveStore
  readonly holds: HoldGuard
  readonly now: () => number
  readonly principal: (ref: string, signal?: Cancellable) => Promise<PrincipalRef | null>
  /** Null: every tenant id is taken as given (no directory that lists tenants). */
  readonly tenantExists: ((tenant: string, signal?: Cancellable) => Promise<boolean>) | null
  /** Who made the request, for the audit trail; `client` is what the HTTP mount was given with it. */
  readonly actor: (request: Request, client: unknown, signal?: Cancellable) => Promise<string>
  /** Starts a run in the background; null while a run of this process is in progress. */
  readonly run: (dryRun: boolean, actor: string) => RunStarted | null
  /** A run by id: running, its report, or how it failed; null for an unknown id. */
  readonly runState: (id: string) => Promise<RunState | null>
  readonly startExport: (principal: PrincipalRef & { account: string }, actor: string) => Promise<ExportRecord>
  readonly status: () => Promise<Record<string, unknown>>
}

const NO_STORE = { 'cache-control': 'no-store' }
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...NO_STORE } })

/** RFC 9457 problem details. */
export const problem = (status: number, type: string, detail?: string): Response =>
  new Response(JSON.stringify({ type, status, ...(detail ? { detail } : {}) }), {
    status,
    headers: { 'content-type': 'application/problem+json', ...NO_STORE },
  })

async function body(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    throw new InvalidInput('the body must be JSON')
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** `/api/v1/retention/...`: policies, legal holds, the audit trail, runs and exports, for operators. */
export function retentionHandler(api: RetentionApi) {
  const { state } = api

  async function scopeOf(v: unknown, signal?: Cancellable): Promise<PolicyScope> {
    const s = parseScope(v)
    if (s.type === 'install') return s
    if (s.type === 'tenant') {
      if (api.tenantExists && !(await api.tenantExists(s.tenant, signal)))
        throw new InvalidInput(`no tenant ${s.tenant}`)
      return { type: 'tenant', tenant: s.tenant as TenantId }
    }
    const p = await api.principal(s.principal, signal)
    if (!p) throw new InvalidInput(`no principal ${s.principal}`)
    return { type: 'principal', principal: p.id, name: p.name }
  }

  async function policyFrom(input: unknown, id: string, existing: Policy | null, signal?: Cancellable) {
    if (!isObject(input)) throw new InvalidInput('a JSON object')
    const scope = await scopeOf(input.scope, signal)
    const mailbox = parseSelector(input.mailbox)
    const { days, archive } = parsePolicyFields(input)
    const clash = (await state.policies(signal)).find(
      (p) => p.id !== id && sameScope(p.scope, scope) && sameSelector(p.mailbox, mailbox),
    )
    if (clash) return { clash }
    const at = api.now()
    const policy: Policy = { id, scope, mailbox, days, archive, createdAt: existing?.createdAt ?? at, updatedAt: at }
    return { policy }
  }

  async function policies(request: Request, rest: string[], actor: string, signal?: Cancellable) {
    const [id] = rest
    const all = await state.policies(signal)
    if (id === undefined) {
      if (request.method === 'GET') return json({ items: all })
      if (request.method !== 'POST') return problem(405, 'method-not-allowed')
      const r = await policyFrom(await body(request), newId(), null, signal)
      if (r.clash) return problem(409, 'policy-exists', `policy ${r.clash.id} covers that scope and mailbox`)
      await state.putPolicy(r.policy, signal)
      await state.audit(
        { at: r.policy.createdAt, actor, action: 'policy-create', target: r.policy.id, detail: describe(r.policy) },
        signal,
      )
      return json(r.policy, 201)
    }
    const existing = all.find((p) => p.id === id)
    if (!existing) return problem(404, 'not-found', `no policy ${id}`)
    if (request.method === 'GET') return json(existing)
    if (request.method === 'DELETE') {
      await state.deletePolicy(id, signal)
      await state.audit(
        { at: api.now(), actor, action: 'policy-delete', target: id, detail: describe(existing) },
        signal,
      )
      return new Response(null, { status: 204, headers: NO_STORE })
    }
    if (request.method !== 'PUT') return problem(405, 'method-not-allowed')
    const r = await policyFrom(await body(request), id, existing, signal)
    if (r.clash) return problem(409, 'policy-exists', `policy ${r.clash.id} covers that scope and mailbox`)
    await state.putPolicy(r.policy, signal)
    await state.audit(
      { at: r.policy.updatedAt, actor, action: 'policy-update', target: id, detail: describe(r.policy) },
      signal,
    )
    return json(r.policy)
  }

  async function holds(request: Request, rest: string[], actor: string, signal?: Cancellable) {
    const [id, verb] = rest
    if (id === undefined) {
      if (request.method === 'GET') return json({ items: await state.holds(signal) })
      if (request.method !== 'POST') return problem(405, 'method-not-allowed')
      const input = await body(request)
      const reason = parseReason(input)
      const s = await scopeOf(isObject(input) ? input.scope : undefined, signal)
      if (s.type === 'install') throw new InvalidInput('scope.type: tenant or principal')
      let scope: HoldScope = s as HoldScope
      if (s.type === 'principal') {
        const p = (await api.principal(s.principal, signal)) as PrincipalRef
        if (!p.account) throw new InvalidInput(`principal ${p.name} has no mailbox`)
        scope = { ...s, account: p.account as never }
      }
      const at = api.now()
      const hold: Hold = {
        id: newId(),
        scope,
        reason,
        createdAt: at,
        createdBy: actor,
        releasedAt: null,
        releasedBy: null,
      }
      await state.putHold(hold, signal)
      await state.audit(
        { at, actor, action: 'hold-create', target: hold.id, detail: `${holdTarget(hold)}: ${reason}` },
        signal,
      )
      await api.holds.refresh(signal)
      return json(hold, 201)
    }
    const hold = (await state.holds(signal)).find((h) => h.id === id)
    if (!hold) return problem(404, 'not-found', `no hold ${id}`)
    if (verb === undefined && request.method === 'GET') return json(hold)
    if (verb !== 'release') return problem(404, 'not-found')
    if (request.method !== 'POST') return problem(405, 'method-not-allowed')
    if (hold.releasedAt !== null) return problem(409, 'released', `hold ${id} was released`)
    const at = api.now()
    const released: Hold = { ...hold, releasedAt: at, releasedBy: actor }
    await state.putHold(released, signal)
    await state.audit({ at, actor, action: 'hold-release', target: id, detail: holdTarget(hold) }, signal)
    await api.holds.refresh(signal)
    return json(released)
  }

  async function exports(request: Request, rest: string[], actor: string, signal?: Cancellable) {
    const [id] = rest
    if (id !== undefined) {
      if (request.method !== 'GET') return problem(405, 'method-not-allowed')
      const rec = await state.exportRecord(id, signal)
      if (!rec) return problem(404, 'not-found', `no export ${id}`)
      if (rest.length === 1) return json(rec)
      if (rest.length > 2 || rest[1] !== 'download') return problem(404, 'not-found')
      if (rec.status !== 'done') return problem(409, 'not-done', `export ${id} is ${rec.status}`)
      await state.audit({ at: api.now(), actor, action: 'export-download', target: rec.id, detail: rec.name }, signal)
      return download(rec, signal)
    }
    if (request.method === 'GET')
      return json({ items: (await state.exports(signal)).sort((a, b) => b.createdAt - a.createdAt) })
    if (request.method !== 'POST') return problem(405, 'method-not-allowed')
    const input = await body(request)
    const ref = isObject(input) && typeof input.principal === 'string' ? input.principal : ''
    const p = ref ? await api.principal(ref, signal) : null
    if (!p) throw new InvalidInput(`principal: no principal ${JSON.stringify(ref)}`)
    if (!p.account) throw new InvalidInput(`principal ${p.name} has no mailbox`)
    return json(await api.startExport({ ...p, account: p.account }, actor), 202)
  }

  /** The files under the export's own key prefix as a tar archive, named by their keys below it. */
  function download(rec: ExportRecord, signal?: Cancellable): Response {
    const prefix = `${exportBase(rec.id)}/`
    async function* files() {
      for (const key of await listAll(api.archive, prefix, signal)) {
        const bytes = await api.archive.get(checkKey(key), signal)
        if (bytes) yield { name: key.slice(prefix.length), bytes }
      }
    }
    return new Response(tarStream(files(), rec.updatedAt), {
      headers: {
        'content-type': 'application/x-tar',
        'content-disposition': `attachment; filename="export-${segment(rec.name)}-${rec.id}.tar"`,
        'x-content-type-options': 'nosniff',
        ...NO_STORE,
      },
    })
  }

  async function runs(request: Request, rest: string[], url: URL, actor: string, signal?: Cancellable) {
    const [id] = rest
    if (id !== undefined) {
      if (request.method !== 'GET') return problem(405, 'method-not-allowed')
      const run = await api.runState(id)
      return run ? json(run) : problem(404, 'not-found', `no run ${id}`)
    }
    if (request.method === 'GET') return json({ items: await state.runs(limit(url, 20), signal) })
    if (request.method !== 'POST') return problem(405, 'method-not-allowed')
    const input = await body(request)
    const started = api.run(isObject(input) && input.dryRun === true, actor)
    return started ? json(started, 202) : problem(409, 'running', 'a retention run is in progress')
  }

  return async (request: Request, signal?: Cancellable, client?: unknown): Promise<Response> => {
    const url = new URL(request.url)
    const segments = pathSegments(url.pathname)
    if (!segments) return problem(400, 'invalid', 'malformed percent-encoding')
    const [section, ...rest] = segments
    try {
      const reads = request.method === 'GET' && !url.pathname.endsWith('/download')
      const actor = reads ? '' : await api.actor(request, client, signal)
      switch (section) {
        case 'status':
          return json(await api.status())
        case 'policies':
          return await policies(request, rest, actor, signal)
        case 'holds':
          return await holds(request, rest, actor, signal)
        case 'exports':
          return await exports(request, rest, actor, signal)
        case 'runs':
          return await runs(request, rest, url, actor, signal)
        case 'audit':
          return json({ items: await state.auditTrail(limit(url, 100), signal) })
        default:
          return problem(404, 'not-found')
      }
    } catch (err) {
      if (err instanceof InvalidInput) return problem(400, 'invalid', err.message)
      throw err
    }
  }
}

/** The decoded segments below `/api/v1/retention`; null for a malformed escape. */
function pathSegments(pathname: string): string[] | null {
  try {
    return pathname
      .replace(/^\/api\/v1\/retention\/?/, '')
      .split('/')
      .filter(Boolean)
      .map(decodeURIComponent)
  } catch {
    return null
  }
}

function limit(url: URL, fallback: number): number {
  const n = Number(url.searchParams.get('limit') ?? fallback)
  return Number.isInteger(n) && n > 0 ? Math.min(n, 1000) : fallback
}

const holdTarget = (h: Hold) => (h.scope.type === 'tenant' ? `tenant ${h.scope.tenant}` : `principal ${h.scope.name}`)

function describe(p: Policy): string {
  const scope =
    p.scope.type === 'install'
      ? 'install'
      : p.scope.type === 'tenant'
        ? `tenant ${p.scope.tenant}`
        : `principal ${p.scope.name}`
  const mailbox =
    p.mailbox.type === 'all' ? 'all mailboxes' : p.mailbox.type === 'role' ? p.mailbox.role : p.mailbox.name
  return `${scope}, ${mailbox}: ${p.days} days${p.archive ? ', archived' : ''}`
}
