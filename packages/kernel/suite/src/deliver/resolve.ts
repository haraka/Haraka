import type { AccountId, Address, Cancellable, HookKernel, Logger, PrincipalId, Reply } from 'haraka/core'
import type { AddressResolution, DirectoryBackend, Principal } from '#auth'
import { splitDetail, toAddress } from './address.ts'
import type { DeliverHooks, LocalDelivery, LocalRecipient, MailingLists, RecipientOutcome } from './index.ts'
import { deferred, fromRefusal, rejected, UNKNOWN_USER } from './replies.ts'

/** Default cap on total visited addresses/principals per recipient expansion (blocks DAG & fan-out bombs). */
export const DEFAULT_MAX_EXPANDED = 10_000

export interface ResolveOptions {
  readonly directory: DirectoryBackend
  readonly kernel: HookKernel<DeliverHooks> | undefined
  /** RFC 5233 subaddress separator. */
  readonly detailSeparator: string
  /** Alias, list and forward hops before a branch is refused as a loop (RFC 3463 X.4.6). */
  readonly maxDepth: number
  /** Maximum total addresses/principals visited per recipient expansion (default 10000). */
  readonly maxExpanded?: number
  /** Mailing lists take their own posts; without it every list expands to its members. */
  readonly lists?: MailingLists
}

/** A recipient that is a mailing list (or one of its command addresses), handed whole to `MailingLists.receive`. */
export interface ListRecipient {
  readonly address: Address
  readonly list: Principal
  /** The subaddress (`subscribe`, `bounces-…`); null for a post to the list itself. */
  readonly detail: string | null
  readonly members: readonly string[]
}

/** Where one queue recipient ends up after alias, list and forward expansion. */
export interface Expansion {
  /** Local mailboxes, one per account. */
  readonly locals: Map<AccountId, LocalRecipient>
  /** Addresses outside our local domains (alias targets, forwards). */
  readonly forwards: Set<string>
  readonly lists: Map<PrincipalId, ListRecipient>
  /** Branches that failed; the recipient fails only when nothing else was reached. */
  readonly failures: RecipientOutcome[]
  /** Set when the recipient itself is an address no `deliver_resolve` plugin may take: refused at RCPT TO. */
  refused: Reply | null
  /** The expansion reached `maxExpanded` and stopped: only `failures` says so. */
  exceeded: boolean
}

const UNKNOWN: AddressResolution = { type: 'unknown' }

/** Resolves one recipient recursively (07 §4.2): principal, alias, list, forward, subaddress, domain alias, catch-all. */
export class Resolver {
  readonly #o: ResolveOptions
  readonly #log: Logger
  readonly #signal: Cancellable
  /** Null before a queue item exists (the SMTP-time check): `deliver_resolve` plugins need one, so they do not run. */
  readonly #target: ((rcpt: LocalRecipient) => LocalDelivery) | null

  constructor(
    o: ResolveOptions,
    log: Logger,
    target: ((rcpt: LocalRecipient) => LocalDelivery) | null,
    signal: Cancellable,
  ) {
    this.#o = o
    this.#log = log
    this.#target = target
    this.#signal = signal
  }

  async expand(rcpt: Address): Promise<Expansion> {
    const out: Expansion = {
      locals: new Map(),
      forwards: new Set(),
      lists: new Map(),
      failures: [],
      refused: null,
      exceeded: false,
    }
    const limit = this.#o.maxExpanded ?? DEFAULT_MAX_EXPANDED
    const state = { visited: new Set<string>(), exceeded: false, limit }
    await this.#address(rcpt.address, 0, state, out)
    if (state.exceeded) {
      out.exceeded = true
      out.locals.clear()
      out.forwards.clear()
      out.lists.clear()
      out.failures.length = 0
      out.failures.push(rejected(550, '5.4.6', `<${rcpt.address}>: alias expansion limit (${limit}) exceeded`))
    }
    return out
  }

  async #address(
    address: string,
    depth: number,
    state: { readonly visited: Set<string>; exceeded: boolean; readonly limit: number },
    out: Expansion,
  ): Promise<void> {
    if (state.exceeded) return
    const key = address.toLowerCase()
    if (state.visited.has(key)) {
      this.#log.info(`${address}: already expanded, skipped`)
      return
    }
    if (depth > this.#o.maxDepth) {
      this.#log.warn(`${address}: expansion deeper than ${this.#o.maxDepth}`)
      out.failures.push(rejected(550, '5.4.6', `<${address}>: alias expansion too deep (loop?)`))
      return
    }
    if (state.visited.size >= state.limit) {
      this.#log.warn(`${address}: expansion exceeded limit of ${state.limit}`)
      state.exceeded = true
      return
    }
    state.visited.add(key)
    const found = await this.#lookup(toAddress(address))
    if ('refusal' in found) {
      out.failures.push(found.refusal)
      return
    }
    const { resolution, detail } = found
    switch (resolution.type) {
      case 'principal':
        return this.#principal(toAddress(address), resolution, detail ?? resolution.detail, depth, state, out)
      case 'alias':
        for (const t of resolution.targets) await this.#address(t, depth + 1, state, out)
        return
      case 'list':
        if (await this.#o.lists?.has(resolution.list.id, this.#signal)) {
          const { list, members } = resolution
          const command = (detail ?? resolution.detail)?.toLowerCase() ?? null
          out.lists.set(list.id, { address: toAddress(address), list, detail: command, members })
          return
        }
        if (resolution.commandAddress) {
          // only a mailing list has team-subscribe@: a plain list's is a new address its owner never made
          const unknown = UNKNOWN_USER(address)
          out.failures.push(unknown)
          if (depth === 0) out.refused = unknown.reply
          return
        }
        for (const t of resolution.members) await this.#address(t, depth + 1, state, out)
        return
      case 'forward': {
        for (const t of resolution.targets) await this.#address(t, depth + 1, state, out)
        if (!resolution.keepCopy || state.exceeded) return
        const owner = await this.#o.directory.lookup(address, this.#signal)
        if (owner)
          return this.#principal(
            toAddress(address),
            { type: 'principal', principal: owner, detail: null },
            null,
            depth,
            state,
            out,
          )
        out.failures.push(UNKNOWN_USER(address))
        return
      }
      case 'unknown':
        if (depth > 0 && (await this.#external(address))) {
          out.forwards.add(address)
          return
        }
        out.failures.push(UNKNOWN_USER(address))
    }
  }

  /** An address our domains do not hold: alias and forward targets there are forwarded. */
  async #external(address: string): Promise<boolean> {
    const host = toAddress(address).host
    if (host === null) return false
    const domain = await this.#o.directory.domain(host, this.#signal)
    return domain === null || domain.kind === 'relay'
  }

  /**
   * Directory, then subaddress, then domain alias, then `deliver_resolve` plugins, then the domain catch-all. A
   * refusal is returned in place of a resolution.
   */
  async #lookup(
    address: Address,
  ): Promise<{ resolution: AddressResolution; detail: string | null } | { refusal: RecipientOutcome }> {
    const dir = this.#o.directory
    const found = await dir.resolveAddress(address.address, this.#signal)
    if (found.type !== 'unknown') return { resolution: found, detail: null }
    // a directory that cuts with each domain's separators has refused this subaddress already
    const split = dir.capabilities.subaddress ? null : splitDetail(address.address, this.#o.detailSeparator)
    if (split) {
      const base = await dir.resolveAddress(split.base, this.#signal)
      if (base.type !== 'unknown') return { resolution: base, detail: split.detail }
    }
    const domain = address.host === null ? null : await dir.domain(address.host, this.#signal)
    if (domain?.kind === 'alias' && domain.aliasOf !== undefined)
      return { resolution: { type: 'alias', targets: [`${address.user}@${domain.aliasOf}`] }, detail: null }
    const plugin = await this.#plugins(address)
    if (plugin) return plugin
    if (domain?.catchAll !== undefined) {
      const principal = await dir.principal(domain.catchAll, this.#signal)
      if (principal)
        return { resolution: { type: 'principal', principal, detail: null }, detail: split?.detail ?? null }
    }
    return { resolution: UNKNOWN, detail: null }
  }

  async #plugins(
    address: Address,
  ): Promise<{ resolution: AddressResolution; detail: null } | { refusal: RecipientOutcome } | undefined> {
    const kernel = this.#o.kernel
    if (!kernel || !this.#target) return undefined
    const rcpt: LocalRecipient = { address, resolution: UNKNOWN, principal: null, account: null, detail: null }
    const r = await kernel.provide('deliver_resolve', this.#target(rcpt), address)
    if (r.decision) return { refusal: fromRefusal(r.decision) }
    if (r.value === undefined || r.value.type === 'unknown') return undefined
    return { resolution: r.value, detail: null }
  }

  async #principal(
    address: Address,
    resolution: Extract<AddressResolution, { type: 'principal' }>,
    detail: string | null,
    depth: number,
    state: { readonly visited: Set<string>; exceeded: boolean; readonly limit: number },
    out: Expansion,
  ): Promise<void> {
    if (state.exceeded) return
    if (resolution.masked?.state === 'deleted') {
      const unknown = UNKNOWN_USER(address.address)
      out.failures.push(unknown)
      if (depth === 0) out.refused = unknown.reply
      return
    }
    const p = resolution.principal
    if (p.disabled) {
      out.failures.push(rejected(550, '5.2.1', `<${address.address}>: mailbox disabled`))
      return
    }
    if (p.account === null) return this.#members(address, p, depth, state, out)
    if (out.locals.has(p.account)) {
      this.#log.info(`${address.address}: account ${p.account} already gets a copy`)
      return
    }
    out.locals.set(p.account, { address, resolution, principal: p, account: p.account, detail })
  }

  /** A group or list principal without a mailbox of its own: its members get the copy. */
  async #members(
    address: Address,
    p: Principal,
    depth: number,
    state: { readonly visited: Set<string>; exceeded: boolean; readonly limit: number },
    out: Expansion,
  ): Promise<void> {
    if (!p.members?.length) {
      out.failures.push(UNKNOWN_USER(address.address))
      return
    }
    if (depth >= this.#o.maxDepth) {
      out.failures.push(rejected(550, '5.4.6', `<${address.address}>: group nesting too deep (loop?)`))
      return
    }
    for (const id of p.members) {
      if (state.exceeded) return
      const pKey = `principal:${id}`
      if (state.visited.has(pKey)) continue
      if (state.visited.size >= state.limit) {
        this.#log.warn(`${address.address}: group expansion exceeded limit of ${state.limit}`)
        state.exceeded = true
        return
      }
      state.visited.add(pKey)
      const member = await this.#o.directory.principal(id, this.#signal)
      if (member === null) {
        this.#log.warn(`${address.address}: member ${id} does not exist`)
        continue
      }
      const memberAddress = toAddress(member.emails[0] ?? address.address)
      await this.#principal(
        memberAddress,
        { type: 'principal', principal: member, detail: null },
        null,
        depth + 1,
        state,
        out,
      )
    }
  }
}

/** A directory failure is temporary: the recipient is retried. */
export const directoryFailure = (address: string): RecipientOutcome =>
  deferred(451, '4.4.3', `<${address}>: directory unavailable, try again later`)
