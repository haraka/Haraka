import type { Cancellable, PrincipalId } from 'haraka/core'
import type {
  MaskedEmail,
  MaskedEmailChanges,
  MaskedEmailCreate,
  MaskedEmailPatch,
  MaskedEmailState,
  MaskedEmailStore,
  MaskedTarget,
  Principal,
} from 'haraka/sasl'
import { DirectoryError } from './errors.ts'
import { type MaskedRandom, maskedLocalPart, prefixProblem } from './masked-words.ts'
import type { SqlDb, SqlRow } from './sql-db.ts'

export const MASKED_STATES: readonly MaskedEmailState[] = ['pending', 'enabled', 'disabled', 'deleted']

/** Fastmail deletes a pending address that took no mail within a day of its creation. */
export const PENDING_TTL_MS = 86_400_000

/** Addresses one principal may make in an hour; each is kept for good, so the table only grows. */
export const MASKED_PER_HOUR = 50

/** Candidates tried before giving up on finding a free address. */
const ATTEMPTS = 20

const TEXT_LIMITS = { forDomain: 255, description: 255, url: 2048, createdBy: 255 } as const

/** Why one field of a create or update cannot be stored, or null. */
export function maskedFieldProblem(
  input: MaskedEmailPatch & { readonly emailPrefix?: string; readonly createdBy?: string },
  creating: boolean,
): { readonly property: string; readonly message: string } | null {
  if (input.state !== undefined && !MASKED_STATES.includes(input.state))
    return { property: 'state', message: `state must be one of ${MASKED_STATES.join(', ')}` }
  if (creating && input.state === 'deleted') return { property: 'state', message: 'a new address cannot be deleted' }
  for (const [property, max] of Object.entries(TEXT_LIMITS)) {
    const v = (input as Record<string, unknown>)[property]
    if (v === undefined || (v === null && property === 'url')) continue
    // biome-ignore lint/suspicious/noControlCharactersInRegex: labels are one line of text
    if (typeof v !== 'string' || v.length > max || /[\x00-\x1f\x7f]/.test(v))
      return { property, message: `${property} must be text of at most ${max} characters` }
  }
  if (input.emailPrefix !== undefined) {
    const problem = prefixProblem(input.emailPrefix)
    if (problem) return { property: 'emailPrefix', message: problem }
  }
  return null
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))

function fromRow(row: SqlRow): MaskedEmail {
  return {
    id: String(row.id),
    email: String(row.address),
    principal: String(row.principal) as PrincipalId,
    state: String(row.state) as MaskedEmailState,
    forDomain: String(row.for_domain),
    description: String(row.description),
    url: row.url === null ? null : String(row.url),
    createdBy: String(row.created_by),
    createdAt: Number(row.created_at),
    lastMessageAt: num(row.last_message_at),
  }
}

export interface SqlMaskedEmailsOptions {
  readonly db: SqlDb
  /** The directory's principal read, inside the caller's transaction. */
  readonly principal: (id: PrincipalId, signal: Cancellable | undefined, db: SqlDb) => Promise<Principal | null>
  /** The subaddress separators of a domain that sets none. */
  readonly separators: string
  readonly now: () => number
  readonly newId: (prefix: string) => string
  readonly random: MaskedRandom
  /** How often a watched principal's state is read to see another process's writes; default 3 s. */
  readonly pollMs?: number
}

/**
 * Masked addresses in the SQL directory. A principal's writes take the next value of its `masked_modseq` row (a row
 * lock in Postgres), which is the RFC 8620 state of its list. Rows are never deleted: a destroyed address keeps its
 * row so it is never handed out again.
 */
export class SqlMaskedEmails implements MaskedEmailStore {
  readonly #o: SqlMaskedEmailsOptions
  readonly #watchers = new Map<PrincipalId, Set<() => void>>()
  readonly #polls = new Map<PrincipalId, NodeJS.Timeout>()

  constructor(options: SqlMaskedEmailsOptions) {
    this.#o = options
  }

  get #db() {
    return this.#o.db
  }

  /**
   * Calls `changed` after each write to the principal's addresses, also one made by another process (`haraka masked`,
   * a plugin): while watched, the principal's state is read every `pollMs`, since every write moves it.
   */
  watch(principal: PrincipalId, changed: () => void): () => void {
    const set = this.#watchers.get(principal) ?? new Set()
    set.add(changed)
    this.#watchers.set(principal, set)
    if (!this.#polls.has(principal)) this.#poll(principal)
    return () => {
      set.delete(changed)
      if (set.size || this.#watchers.get(principal) !== set) return
      this.#watchers.delete(principal)
      clearInterval(this.#polls.get(principal))
      this.#polls.delete(principal)
    }
  }

  #poll(principal: PrincipalId): void {
    let seen: number | null = null
    let reading = false
    const timer = setInterval(() => {
      if (reading) return
      reading = true
      this.#state(principal)
        .then((now) => {
          if (seen !== null && now !== seen) this.#changed(principal)
          seen = now
        })
        .catch(() => {})
        .finally(() => {
          reading = false
        })
    }, this.#o.pollMs ?? 3000)
    timer.unref()
    this.#polls.set(principal, timer)
    // the baseline: a write before the first tick must not read as the state it started from
    void this.#state(principal).then(
      (now) => {
        seen ??= now
      },
      () => {},
    )
  }

  #changed(principal: PrincipalId): void {
    for (const fn of this.#watchers.get(principal) ?? []) fn()
  }

  /** Delivery's view of `address`: a destroyed or expired one reads as `deleted`. */
  async target(address: string, signal?: Cancellable): Promise<(MaskedTarget & { principal: PrincipalId }) | null> {
    const rows = await this.#db.all(
      'SELECT id, principal, state, destroyed, created_at FROM masked_emails WHERE address = $1',
      [address],
      signal,
    )
    const row = rows[0]
    if (!row) return null
    const expired = row.state === 'pending' && Number(row.created_at) < this.#o.now() - PENDING_TTL_MS
    return {
      id: String(row.id),
      principal: String(row.principal) as PrincipalId,
      state: Number(row.destroyed) === 1 || expired ? 'deleted' : (String(row.state) as MaskedEmailState),
    }
  }

  async #bump(tx: SqlDb, principal: PrincipalId, signal?: Cancellable): Promise<number> {
    const rows = await tx.all(
      `INSERT INTO masked_modseq (principal, modseq) VALUES ($1, 1)
       ON CONFLICT (principal) DO UPDATE SET modseq = masked_modseq.modseq + 1 RETURNING modseq`,
      [principal],
      signal,
    )
    return Number(rows[0]?.modseq)
  }

  /** Destroys the principal's pending addresses past `PENDING_TTL_MS`. */
  async #sweep(principal: PrincipalId, signal?: Cancellable): Promise<void> {
    const cutoff = this.#o.now() - PENDING_TTL_MS
    const expired = `principal = $1 AND state = 'pending' AND destroyed = 0 AND created_at < $2`
    if (!(await this.#db.all(`SELECT 1 FROM masked_emails WHERE ${expired}`, [principal, cutoff], signal)).length)
      return
    await this.#db.transaction(async (tx) => {
      const modseq = await this.#bump(tx, principal, signal)
      await tx.run(
        `UPDATE masked_emails SET state = 'deleted', destroyed = 1, modseq = $3 WHERE ${expired}`,
        [principal, cutoff, modseq],
        signal,
      )
    }, signal)
    this.#changed(principal)
  }

  async list(principal: PrincipalId, signal?: Cancellable): Promise<readonly MaskedEmail[]> {
    await this.#sweep(principal, signal)
    const rows = await this.#db.all(
      'SELECT * FROM masked_emails WHERE principal = $1 AND destroyed = 0 ORDER BY created_modseq',
      [principal],
      signal,
    )
    return rows.map(fromRow)
  }

  async #state(principal: PrincipalId, signal?: Cancellable): Promise<number> {
    const rows = await this.#db.all('SELECT modseq FROM masked_modseq WHERE principal = $1', [principal], signal)
    return Number(rows[0]?.modseq ?? 0)
  }

  async state(principal: PrincipalId, signal?: Cancellable): Promise<string> {
    await this.#sweep(principal, signal)
    return String(await this.#state(principal, signal))
  }

  async changes(
    principal: PrincipalId,
    since: string,
    max: number | null,
    signal?: Cancellable,
  ): Promise<MaskedEmailChanges> {
    if (!/^\d{1,15}$/.test(since)) throw new DirectoryError('DIRECTORY_INVALID', `unknown state ${since}`)
    const from = Number(since)
    await this.#sweep(principal, signal)
    const current = await this.#state(principal, signal)
    if (from > current) throw new DirectoryError('DIRECTORY_INVALID', `unknown state ${since}`)
    const rows = await this.#db.all(
      `SELECT id, created_modseq, modseq, destroyed FROM masked_emails WHERE principal = $1 AND modseq > $2
       ORDER BY modseq, id`,
      [principal, from],
      signal,
    )
    let take = rows
    let hasMoreChanges = false
    if (max !== null && rows.length > max) {
      // a write's rows all have its modseq: stop at whole writes
      const limit = Number(rows[max]?.modseq)
      take = rows.filter((r) => Number(r.modseq) < limit)
      if (!take.length) throw new DirectoryError('DIRECTORY_LIMIT', 'one write changed more than maxChanges')
      hasMoreChanges = true
    }
    const created: string[] = []
    const updated: string[] = []
    const destroyed: string[] = []
    for (const r of take) {
      const isNew = Number(r.created_modseq) > from
      if (Number(r.destroyed) === 1) {
        if (!isNew) destroyed.push(String(r.id))
      } else (isNew ? created : updated).push(String(r.id))
    }
    const newState = hasMoreChanges ? Number(take.at(-1)?.modseq) : current
    return { oldState: since, newState: String(newState), hasMoreChanges, created, updated, destroyed }
  }

  async create(principal: PrincipalId, input: MaskedEmailCreate, signal?: Cancellable): Promise<MaskedEmail> {
    const problem = maskedFieldProblem(input, true)
    if (problem) throw new DirectoryError('DIRECTORY_INVALID', problem.message)
    const now = this.#o.now()
    const made = await this.#db.transaction(async (tx) => {
      const owner = await this.#o.principal(principal, signal, tx)
      if (!owner || owner.account === null)
        throw new DirectoryError('DIRECTORY_NOT_FOUND', `no account for principal ${principal}`)
      const recent = await tx.all(
        'SELECT COUNT(*) AS n FROM masked_emails WHERE principal = $1 AND created_at > $2',
        [principal, now - 3_600_000],
        signal,
      )
      if (Number(recent[0]?.n) >= MASKED_PER_HOUR)
        throw new DirectoryError('DIRECTORY_LIMIT', `at most ${MASKED_PER_HOUR} masked addresses an hour`)
      const { domain, separators } = await this.#domainFor(tx, owner, signal)
      let address: string | null = null
      for (let i = 0; i < ATTEMPTS && address === null; i++) {
        const local = maskedLocalPart(this.#o.random, input.emailPrefix)
        if (!(await this.#taken(tx, local, domain, separators, signal))) address = `${local}@${domain}`
      }
      if (address === null) throw new DirectoryError('DIRECTORY_CONFLICT', 'no free masked address found')
      const modseq = await this.#bump(tx, principal, signal)
      const id = this.#o.newId('m')
      await tx.run(
        `INSERT INTO masked_emails (id, address, principal, state, for_domain, description, url, created_by,
         created_at, created_modseq, modseq) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
        [
          id,
          address,
          principal,
          input.state ?? 'pending',
          input.forDomain ?? '',
          input.description ?? '',
          input.url ?? null,
          input.createdBy,
          now,
          modseq,
        ],
        signal,
      )
      return fromRow((await tx.all('SELECT * FROM masked_emails WHERE id = $1', [id], signal))[0] as SqlRow)
    }, signal)
    this.#changed(principal)
    return made
  }

  /**
   * The domain a new address goes on: the first domain of the owner's addresses that allows masked ones
   * (`DomainInfo.maskedEmail`, absent: only the primary address's domain).
   */
  async #domainFor(
    tx: SqlDb,
    owner: Principal,
    signal?: Cancellable,
  ): Promise<{ readonly domain: string; readonly separators: string }> {
    const domainOf = (e: string) => e.slice(e.lastIndexOf('@') + 1)
    const primary = owner.emails.find((e) => !e.startsWith('*@'))
    for (const name of new Set(owner.emails.map(domainOf))) {
      const row = (
        await tx.all('SELECT kind, masked_email, separators FROM domains WHERE name = $1', [name], signal)
      )[0]
      if (row?.kind !== 'local') continue
      const allowed =
        row.masked_email === null ? primary !== undefined && name === domainOf(primary) : num(row.masked_email) === 1
      if (allowed)
        return { domain: name, separators: row.separators === null ? this.#o.separators : String(row.separators) }
    }
    throw new DirectoryError('DIRECTORY_INVALID', 'none of your domains allows masked addresses')
  }

  /**
   * Whether `local@domain` is in use, or would take mail from an address in use: a domain that cuts subaddresses at
   * `.` reads `bob.otter12@` as `bob@`'s subaddress.
   */
  async #taken(tx: SqlDb, local: string, domain: string, separators: string, signal?: Cancellable): Promise<boolean> {
    const bases = [local]
    for (let i = 1; i < local.length; i++) if (separators.includes(local[i] as string)) bases.push(local.slice(0, i))
    for (const base of bases) {
      const address = `${base}@${domain}`
      const used = await tx.all(
        `SELECT 1 FROM emails WHERE address = $1 UNION ALL SELECT 1 FROM aliases WHERE address = $1
         UNION ALL SELECT 1 FROM principals WHERE name = $1 UNION ALL SELECT 1 FROM masked_emails WHERE address = $1`,
        [address],
        signal,
      )
      if (used.length) return true
    }
    return false
  }

  async update(
    principal: PrincipalId,
    id: string,
    patch: MaskedEmailPatch,
    signal?: Cancellable,
  ): Promise<MaskedEmail> {
    const problem = maskedFieldProblem(patch, false)
    if (problem) throw new DirectoryError('DIRECTORY_INVALID', problem.message)
    await this.#sweep(principal, signal)
    const updated = await this.#db.transaction(async (tx) => {
      const current = await this.#live(tx, principal, id, signal)
      if (patch.state === 'pending' && current.state !== 'pending')
        throw new DirectoryError('DIRECTORY_INVALID', 'state cannot go back to pending')
      const next = { ...current, ...patch }
      const modseq = await this.#bump(tx, principal, signal)
      await tx.run(
        `UPDATE masked_emails SET state = $1, for_domain = $2, description = $3, url = $4, modseq = $5 WHERE id = $6`,
        [next.state, next.forDomain, next.description, next.url, modseq, id],
        signal,
      )
      return next
    }, signal)
    this.#changed(principal)
    return updated
  }

  async #live(tx: SqlDb, principal: PrincipalId, id: string, signal?: Cancellable): Promise<MaskedEmail> {
    const rows = await tx.all(
      'SELECT * FROM masked_emails WHERE id = $1 AND principal = $2 AND destroyed = 0',
      [id, principal],
      signal,
    )
    if (!rows[0]) throw new DirectoryError('DIRECTORY_NOT_FOUND', `no masked address ${id}`)
    return fromRow(rows[0])
  }

  async destroy(principal: PrincipalId, id: string, signal?: Cancellable): Promise<void> {
    await this.#sweep(principal, signal)
    await this.#db.transaction(async (tx) => {
      await this.#live(tx, principal, id, signal)
      const modseq = await this.#bump(tx, principal, signal)
      await tx.run(
        "UPDATE masked_emails SET state = 'deleted', destroyed = 1, modseq = $1 WHERE id = $2",
        [modseq, id],
        signal,
      )
    }, signal)
    this.#changed(principal)
  }

  async received(id: string, at: number, signal?: Cancellable): Promise<void> {
    const principal = await this.#db.transaction(async (tx) => {
      const row = (await tx.all('SELECT principal FROM masked_emails WHERE id = $1 AND destroyed = 0', [id], signal))[0]
      if (!row) return null
      const owner = String(row.principal) as PrincipalId
      const modseq = await this.#bump(tx, owner, signal)
      await tx.run(
        `UPDATE masked_emails SET last_message_at = $1, modseq = $2,
         state = CASE WHEN state = 'pending' THEN 'enabled' ELSE state END WHERE id = $3`,
        [at, modseq, id],
        signal,
      )
      return owner
    }, signal)
    if (principal !== null) this.#changed(principal)
  }
}
