import { createHash } from 'node:crypto'
import { hasControl } from '@haraka/smtp/protocol'
import { dateZone, htmlToText, parseDate } from '@haraka/message-index'
import type { MimePart } from '@haraka/message-index'
import type { AddressPart, Command, CompiledScript, IndexSpec, MatchSpec, SetModifier, Str, Test } from './compile.ts'
import { normalizeNotify, normalizeRet, validAddress } from './compile.ts'
import { datePart, zoneMinutes } from './date.ts'
import type { Position } from './lexer.ts'
import { type ComparatorName, compare, fold, matchOne, PatternError, relationHolds } from './match.ts'
import {
  ADDRESS_HEADERS,
  addressesOf,
  fieldValue,
  type HeaderField,
  type LargeText,
  type ParsedAddress,
  type SieveMessage,
  splitAddress,
} from './message.ts'
import { encodeHeaderValue } from './mime-encode.ts'
import {
  type EditedMessage,
  editMessage,
  encodePartReplacement,
  type EncloseSpec,
  extractMimeOption,
  type PartReplacement,
  type RootReplacement,
  walkMimeParts,
} from './mime.ts'
import type { NotifyMethodHandler } from './notify.ts'

type MaybePromise<T> = T | Promise<T>

export interface RunLimits {
  /** Commands run, tests evaluated and value/key comparisons made. */
  readonly maxSteps: number
  /** Distinct redirect addresses per message. */
  readonly maxRedirects: number
  /** Recipients (To and Cc) of one `mailto:` notification (RFC 5436 §3.2 lets implementations limit them). */
  readonly maxNotifyRecipients: number
  /** Nesting of include. */
  readonly maxIncludeDepth: number
  /** Value length of one variable (RFC 5229 §6 lets it be truncated). */
  readonly maxVariableLength: number
  /** Largest string produced by variable interpolation (stops `${a}${a}...` memory amplification). */
  readonly maxStringLength: number
  /** Bytes editheader / replace / enclose add to a message (the original's bytes are streamed into the result). */
  readonly maxEditedBytes: number
  readonly maxActions: number
  /**
   * Bytes of a body value (a part, the raw body) read whole. A larger one is read in windows: `:contains` searches all
   * of it, the other match types and the HTML-to-text conversion see its first `maxBodyValue` characters.
   */
  readonly maxBodyValue: number
}

export const DEFAULT_RUN_LIMITS: RunLimits = {
  maxSteps: 250_000,
  maxRedirects: 4,
  maxNotifyRecipients: 5,
  maxIncludeDepth: 8,
  maxVariableLength: 64 * 1024,
  maxStringLength: 256 * 1024,
  maxEditedBytes: 50 * 1024 * 1024,
  maxActions: 64,
  maxBodyValue: 1 << 20,
}

export interface SieveEnvelope {
  /** The reverse-path, empty for the null sender. */
  readonly from: string
  readonly to: string
  readonly auth?: string | null
  /**
   * RFC 5233: `to` split into user and detail as the server's address resolution split it (null detail: none).
   * Absent: `to` splits like any other address.
   */
  readonly toSubaddress?: { readonly user: string; readonly detail: string | null }
}

/** Everything a script may ask about the world. Each seam is optional; a missing one answers "no". */
export interface SieveEnvironment {
  readonly message: SieveMessage
  readonly envelope: SieveEnvelope
  readonly now?: () => number
  /** Minutes east of UTC for `date`/`currentdate` without `:zone`; default the process's local zone. */
  readonly localZone?: (ms: number) => number
  /** RFC 7352: the id was recorded and has not expired. */
  readonly duplicate?: (id: string) => MaybePromise<boolean>
  readonly mailboxExists?: (name: string) => MaybePromise<boolean>
  readonly specialUseExists?: (mailbox: string | null, uses: readonly string[]) => MaybePromise<boolean>
  /** RFC 6609: the named script, compiled; null when it does not exist. A compile error throws. */
  readonly include?: (name: string, location: 'personal' | 'global') => MaybePromise<CompiledScript | null>
  /** RFC 5235: the spam likelihood 0–100, null when the message was not tested. */
  readonly spam?: number | null
  /** RFC 5235: 0 (not tested) to 5. */
  readonly virus?: number
  /** RFC 5490 §4: mailbox (`mailbox !== null`) or server (`mailbox === null`) metadata value, or null if absent. */
  readonly metadata?: (mailbox: string | null, annotation: string) => MaybePromise<string | null>
  /** RFC 6134: whether `value` is a member of the list. */
  readonly list?: (name: string, value: string) => MaybePromise<boolean>
  readonly validList?: (name: string) => boolean
  /** RFC 6134 §2.2: recipient addresses for `redirect :list`, or null when the list does not exist. */
  readonly listValues?: (name: string) => MaybePromise<readonly string[] | null>
  /** RFC 5435: pluggable non-`mailto` notification handlers keyed by lowercase scheme. */
  readonly notifyMethods?: Readonly<Record<string, NotifyMethodHandler>>
  /** RFC 5183 items (`domain`, `host`, `name`, `version`, `location`, `phase`, `remote-host`, `remote-ip`). */
  readonly environment?: Readonly<Record<string, string>>
  /**
   * RFC 5233: the subaddress separators of `domain` (lower-case), each of which starts a detail; undefined: `+`.
   */
  readonly separators?: (domain: string) => string | undefined
  /**
   * Every spelling of a domain name or of an address that ends in one (the A-label and the U-label of an IDN, in either
   * normal form, any case), the given one included. `address` and `envelope` with `:domain` or `:all` and `:is`,
   * `:contains`, `:matches` or `:regex` compare the header's and the key's spellings, so any of them matches; without
   * it only the same spelling does.
   */
  readonly addressSpellings?: (text: string) => readonly string[]
  /** Initial internal IMAP flags (RFC 6785 §3.5: in imapsieve, scripts start with the message's current flags). */
  readonly initialFlags?: readonly string[]
  readonly limits?: Partial<RunLimits>
}

export type SieveResultAction =
  | { readonly action: 'keep'; readonly flags: readonly string[]; readonly implicit: boolean }
  | {
      readonly action: 'fileinto'
      readonly mailbox: string
      readonly flags: readonly string[]
      readonly create: boolean
      readonly specialUse: string | null
    }
  | {
      readonly action: 'redirect'
      readonly address: string
      readonly copy: boolean
      readonly notify?: string
      readonly ret?: 'FULL' | 'HDRS'
    }
  | { readonly action: 'discard' }
  | { readonly action: 'reject' | 'ereject'; readonly reason: string }
  | {
      readonly action: 'vacation'
      readonly reason: string
      readonly seconds: number | null
      readonly subject: string | null
      readonly from: string | null
      readonly addresses: readonly string[]
      readonly mime: boolean
      /** RFC 5230 §4.2: the tracking handle, explicit or derived from the arguments. */
      readonly handle: string
    }
  | {
      readonly action: 'notify'
      readonly method: string
      readonly from: string | null
      readonly importance: '1' | '2' | '3'
      readonly options: readonly string[]
      readonly message: string | null
    }

export interface DuplicateMark {
  readonly id: string
  readonly seconds: number | null
  /** `:last`, or a first sighting: the expiry restarts now. */
  readonly refresh: boolean
}

export interface SieveResult {
  readonly actions: readonly SieveResultAction[]
  /** Set when the script failed; `actions` is then the implicit keep alone (RFC 5228 §2.10.6). */
  readonly error: SieveRuntimeError | null
  /** RFC 7352 ids to record; only on success. */
  readonly duplicates: readonly DuplicateMark[]
  /** The message as editheader, replace and enclose left it, or null when unchanged. */
  readonly edited: EditedMessage | null
  readonly steps: number
}

export class SieveRuntimeError extends Error {
  readonly pos: Position | null
  constructor(message: string, pos: Position | null) {
    super(pos ? `line ${pos.line}: ${message}` : message)
    this.pos = pos
  }
}

class Stop {}
class Return {}
class Break {
  readonly name: string | null
  constructor(name: string | null) {
    this.name = name
  }
}

const FLAGS_VAR = '\u0000flags'

/** RFC 5293 §6: these may never be deleted. */
const PROTECTED = new Set(['received', 'auto-submitted'])

const SUPPORTED_NOTIFY = new Set(['mailto'])

interface Scope {
  readonly vars: Map<string, string>
  readonly globals: Set<string>
}

/** Runs a compiled script. Never throws for a script problem: failures come back in `error` with an implicit keep. */
export async function run(script: CompiledScript, env: SieveEnvironment): Promise<SieveResult> {
  const r = new Run(script, env)
  return r.execute()
}

class Run {
  readonly script: CompiledScript
  readonly env: SieveEnvironment
  readonly limits: RunLimits
  readonly msg: SieveMessage
  headers: readonly HeaderField[]
  edited = false
  currentPart: MimePart | null = null
  readonly partHeaderCache = new WeakMap<MimePart, Promise<HeaderField[]>>()
  readonly partReplacements = new Map<string, PartReplacement>()
  replacementBytes = 0
  headerBytes = 0
  rootReplacement: RootReplacement | null = null
  encloseSpec: EncloseSpec | null = null
  readonly actions: SieveResultAction[] = []
  readonly duplicates: DuplicateMark[] = []
  readonly globals = new Map<string, string>()
  readonly included = new Set<string>()
  readonly chain: string[] = []
  steps = 0
  implicitKeep = true
  captures: string[] = []
  scope: Scope = { vars: new Map(), globals: new Set() }
  extensions: CompiledScript['extensions']

  constructor(script: CompiledScript, env: SieveEnvironment) {
    this.script = script
    this.env = env
    this.limits = { ...DEFAULT_RUN_LIMITS, ...env.limits }
    this.msg = env.message
    this.headers = env.message.headers
    this.extensions = script.extensions
    if (env.initialFlags?.length) this.scope.vars.set(FLAGS_VAR, splitFlags(env.initialFlags).join(' '))
  }

  async execute(): Promise<SieveResult> {
    try {
      try {
        await this.block(this.script.commands)
      } catch (e) {
        if (!(e instanceof Stop || e instanceof Return)) throw e
      }
      this.checkConflicts()
      if (this.implicitKeep) this.actions.push({ action: 'keep', flags: this.flags(FLAGS_VAR), implicit: true })
      const hasEdits =
        this.edited || this.partReplacements.size > 0 || this.rootReplacement !== null || this.encloseSpec !== null
      const edited = hasEdits
        ? await editMessage(
            this.msg,
            this.headers,
            [...this.partReplacements.values()],
            this.rootReplacement,
            this.encloseSpec,
            this.env.environment?.host || 'localhost',
          )
        : null
      if (edited && edited.held > this.limits.maxEditedBytes) this.fail('edited message size limit reached', null)
      return {
        actions: this.actions,
        error: null,
        duplicates: this.duplicates,
        edited,
        steps: this.steps,
      }
    } catch (e) {
      if (!(e instanceof SieveRuntimeError)) throw e
      // RFC 5293 §7: the implicit keep after an error uses the original header
      return {
        actions: [{ action: 'keep', flags: [], implicit: true }],
        error: e,
        duplicates: [],
        edited: null,
        steps: this.steps,
      }
    }
  }

  fail(message: string, pos: Position | null): never {
    throw new SieveRuntimeError(message, pos)
  }

  step(pos: Position, n = 1): void {
    this.steps += n
    if (this.steps > this.limits.maxSteps) this.fail('instruction limit reached', pos)
  }

  has(ext: string): boolean {
    return (this.extensions as ReadonlySet<string>).has(ext)
  }

  // --- strings and variables

  lookup(name: string, namespace: 'global' | null): string {
    if (/^[0-9]+$/.test(name)) return this.captures[Number(name)] ?? ''
    if (namespace === 'global' || this.scope.globals.has(name)) return this.globals.get(name) ?? ''
    return this.scope.vars.get(name) ?? ''
  }

  assign(name: string, value: string): void {
    const v = value.length > this.limits.maxVariableLength ? value.slice(0, this.limits.maxVariableLength) : value
    if (name.startsWith('global.')) this.globals.set(name.slice(7), v)
    else if (this.scope.globals.has(name)) this.globals.set(name, v)
    else this.scope.vars.set(name, v)
  }

  str(s: Str): string {
    if (typeof s === 'string') return s
    let out = ''
    for (const p of s.parts) {
      const piece = typeof p === 'string' ? p : this.lookup(p.name, p.namespace)
      if (out.length + piece.length > this.limits.maxStringLength) this.fail('string length limit reached', null)
      out += piece
    }
    return out
  }

  strs(list: readonly Str[]): string[] {
    return list.map((s) => this.str(s))
  }

  // --- matching

  /**
   * Any value against any key; sets match variables on a :matches/:regex success when variables are in force. A
   * `LargeText` is searched in windows by `:contains`; the other match types see its start.
   */
  async matchAny(
    m: MatchSpec,
    values: readonly (string | LargeText)[],
    keys: readonly Str[],
    pos: Position,
    spellKeys = false,
  ): Promise<boolean> {
    const given = this.strs(keys)
    const spelling = this.env.addressSpellings
    const expanded = spellKeys && spelling ? [...new Set(given.flatMap((k) => spelling(k)))] : given
    if (m.match.type === 'count') {
      const count = String(values.length)
      this.step(pos, expanded.length)
      return expanded.some((k) =>
        relationHolds((m.match as { relation: 'eq' }).relation, compare(m.comparator, count, k)),
      )
    }
    if (m.match.type !== 'contains') {
      const whole: string[] = []
      for (const v of values) whole.push(typeof v === 'string' ? v : await v.prefix(this.limits.maxBodyValue))
      values = whole
    }
    if (m.match.type === 'list') {
      const list = this.env.list
      if (!list) return false
      for (const name of expanded)
        for (const v of values as string[]) {
          this.step(pos)
          if (await list(name, v)) return true
        }
      return false
    }
    if (m.match.type === 'contains') {
      const folded = expanded.map((k) => fold(m.comparator, k))
      for (const v of values) {
        if (typeof v !== 'string') {
          if (await containsAny(m.comparator, v, folded, (n) => this.step(pos, folded.length * stepsFor(n, 16))))
            return true
          continue
        }
        const text = fold(m.comparator, v)
        for (const k of folded) {
          this.step(pos, stepsFor(text.length, 16))
          if (text.includes(k)) return true
        }
      }
      return false
    }
    // RE2 in JavaScript scans about 8 MB/s, folding about 50 MB/s: a step buys roughly the same time either way
    const shift = m.match.type === 'matches' || m.match.type === 'regex' ? 7 : 10
    const capture = this.has('variables') && (m.match.type === 'matches' || m.match.type === 'regex')
    const captures: string[] = []
    for (const v of values as string[])
      for (const k of expanded) {
        this.step(pos, stepsFor(v.length, shift))
        let hit: boolean
        try {
          hit = matchOne(m, v, k, capture ? captures : undefined)
        } catch (e) {
          if (e instanceof PatternError) this.fail(`bad regular expression: ${e.message}`, pos)
          throw e
        }
        if (hit) {
          if (capture) this.captures = captures
          return true
        }
      }
    return false
  }

  // --- header access

  fields(name: string, index: IndexSpec | null): HeaderField[] {
    return fieldsIn(this.headers, name, index)
  }

  async partHeaders(part: MimePart): Promise<readonly HeaderField[]> {
    if (part.section === '') return this.headers
    let cached = this.partHeaderCache.get(part)
    if (!cached) {
      cached = this.msg.partHeaders(part)
      this.partHeaderCache.set(part, cached)
    }
    return cached
  }

  mimeParts(anychild: boolean): MimePart[] {
    const base = this.currentPart ?? this.msg.root
    return anychild ? [...walkMimeParts(base, true)] : [base]
  }

  /** Adds the values of `part` of every address in `headers` of `source` to `out`. */
  addressValuesIn(
    out: string[],
    source: readonly HeaderField[],
    headers: readonly string[],
    part: AddressPart,
    index: IndexSpec | null,
    spell: boolean,
  ): void {
    for (const h of headers) {
      if (!ADDRESS_HEADERS.has(h.toLowerCase())) continue
      for (const f of fieldsIn(source, h, index))
        for (const a of addressesOf(fieldValue(f))) this.addPartValues(out, a, part, spell)
    }
  }

  addressValues(headers: readonly string[], part: AddressPart, index: IndexSpec | null, spell: boolean): string[] {
    const out: string[] = []
    this.addressValuesIn(out, this.headers, headers, part, index, spell)
    return out
  }

  /** Adds the value of `part` of `a`; for `domain` and `all`, when matching (not counting), one per spelling. */
  addPartValues(out: string[], a: ParsedAddress, part: AddressPart, spell: boolean, split?: string | null): void {
    const v = split === undefined ? addressPartOf(a, part, this.separatorsOf(a.domain)) : split
    if (v === null) return
    if (!spell || a.domain === null) out.push(v)
    else for (const d of this.env.addressSpellings?.(part === 'domain' ? a.domain : a.address) ?? [v]) out.push(d)
  }

  separatorsOf(domain: string | null): string {
    if (domain === null || !this.env.separators) return '+'
    for (const d of this.env.addressSpellings?.(domain) ?? [domain]) {
      const found = this.env.separators(d.toLowerCase())
      if (found !== undefined) return found
    }
    return '+'
  }

  // --- tests

  async test(t: Test): Promise<boolean> {
    this.step(t.pos)
    switch (t.test) {
      case 'true':
        return true
      case 'false':
        return false
      case 'not':
        return !(await this.test(t.operand))
      case 'allof':
        for (const o of t.operands) if (!(await this.test(o))) return false
        return true
      case 'anyof':
        for (const o of t.operands) if (await this.test(o)) return true
        return false
      case 'exists': {
        const names = this.strs(t.headers).map((h) => h.toLowerCase())
        if (!t.mime) return names.every((h) => this.headers.some((f) => f.name.toLowerCase() === h))
        for (const part of this.mimeParts(t.mime.anychild)) {
          const hs = await this.partHeaders(part)
          if (names.every((h) => hs.some((f) => f.name.toLowerCase() === h))) return true
        }
        return false
      }
      case 'size':
        return t.over ? this.msg.size > t.limit : this.msg.size < t.limit
      case 'header': {
        const names = this.strs(t.headers)
        if (!t.mime) {
          const values = names.flatMap((h) => this.fields(h, t.index).map(fieldValue))
          return this.matchAny(t.match, values, t.keys, t.pos)
        }
        const opt =
          t.mime.option?.kind === 'param'
            ? { kind: 'param' as const, params: this.strs(t.mime.option.params) }
            : t.mime.option
        const values: string[] = []
        for (const part of this.mimeParts(t.mime.anychild)) {
          const hs = await this.partHeaders(part)
          for (const h of names)
            for (const f of fieldsIn(hs, h, t.index)) {
              if (opt) values.push(...extractMimeOption(f, opt))
              else values.push(fieldValue(f))
            }
        }
        return this.matchAny(t.match, values, t.keys, t.pos)
      }
      case 'address': {
        const names = this.strs(t.headers)
        const spell = spells(t.match, t.part)
        if (!t.mime)
          return this.matchAny(t.match, this.addressValues(names, t.part, t.index, spell), t.keys, t.pos, spell)
        const values: string[] = []
        for (const part of this.mimeParts(t.mime.anychild))
          this.addressValuesIn(values, await this.partHeaders(part), names, t.part, t.index, spell)
        return this.matchAny(t.match, values, t.keys, t.pos, spell)
      }
      case 'envelope': {
        const values: string[] = []
        for (const p of this.strs(t.parts)) {
          const which = p.toLowerCase()
          const raw =
            which === 'from' ? this.env.envelope.from : which === 'to' ? this.env.envelope.to : this.env.envelope.auth
          if (raw === undefined || raw === null) continue
          if (which !== 'from' && which !== 'to' && which !== 'auth') this.fail(`unknown envelope part "${p}"`, t.pos)
          // RFC 5228 §5.4: the null reverse-path is the empty string whatever the address part
          if (raw === '') {
            values.push('')
            continue
          }
          const split = which === 'to' ? this.env.envelope.toSubaddress : undefined
          const a = splitAddress(raw)
          const own = split && (t.part === 'user' || t.part === 'detail') ? split[t.part] : undefined
          this.addPartValues(values, a, t.part, spells(t.match, t.part), own)
        }
        return this.matchAny(t.match, values, t.keys, t.pos, spells(t.match, t.part))
      }
      case 'body':
        return this.matchAny(t.match, await this.bodyValues(t.transform), t.keys, t.pos)
      case 'date': {
        const values: string[] = []
        const part = this.str(t.datePart)
        for (const f of this.fields(this.str(t.header), t.index)) {
          const text = fieldValue(f)
          // RFC 5260 §4: Received carries the date after the last ";"
          const dateText = f.name.toLowerCase() === 'received' ? text.slice(text.lastIndexOf(';') + 1) : text
          const ms = parseDate(dateText)
          if (ms === null) continue
          const zone = this.zoneFor(t.zone, ms, dateText, t.pos)
          const v = datePart(ms, zone, part)
          if (v === null) this.fail(`unknown date part "${part}"`, t.pos)
          values.push(v as string)
        }
        return this.matchAny(t.match, values, t.keys, t.pos)
      }
      case 'currentdate': {
        const ms = this.now()
        const part = this.str(t.datePart)
        const v = datePart(ms, this.zoneFor(t.zone, ms, '', t.pos), part)
        if (v === null) this.fail(`unknown date part "${part}"`, t.pos)
        return this.matchAny(t.match, [v as string], t.keys, t.pos)
      }
      case 'string': {
        const sources = this.strs(t.sources)
        // RFC 5229 §5: for :count, empty source strings are not counted
        const values = t.match.match.type === 'count' ? sources.filter((s) => s !== '') : sources
        return this.matchAny(t.match, values, t.keys, t.pos)
      }
      case 'hasflag': {
        const names = t.variables ?? [FLAGS_VAR]
        const flags = names.flatMap((n) => this.flags(n))
        return this.matchAny(t.match, flags, t.keys, t.pos)
      }
      case 'duplicate':
        return this.duplicate(t)
      case 'spamtest': {
        const spam = this.env.spam
        const value =
          spam === null || spam === undefined
            ? '0'
            : t.percent
              ? String(Math.round(clamp(spam, 0, 100)))
              : String(1 + Math.round((clamp(spam, 0, 100) * 9) / 100))
        return this.matchAny(t.match, [value], [t.value], t.pos)
      }
      case 'virustest':
        return this.matchAny(t.match, [String(clamp(this.env.virus ?? 0, 0, 5))], [t.value], t.pos)
      case 'valid_notify_method':
        return this.strs(t.uris).every((u) => validNotifyMethod(u, this.env.notifyMethods))
      case 'notify_method_capability': {
        const uri = this.str(t.uri)
        if (!validNotifyMethod(uri, this.env.notifyMethods)) return false
        const cap = this.str(t.capability)
        const scheme = notifyScheme(uri)
        if (scheme === 'mailto') {
          // RFC 5435 §5: mailto cannot tell whether the recipient is online
          if (cap.toLowerCase() !== 'online') return false
          return this.matchAny(t.match, ['maybe'], t.keys, t.pos)
        }
        const handler = scheme ? lookupNotifyMethod(this.env.notifyMethods, scheme) : undefined
        if (!handler) return false
        const val = await handler.capability(uri, cap)
        if (val === null) return false
        return this.matchAny(t.match, [val], t.keys, t.pos)
      }
      case 'mailboxexists': {
        const exists = this.env.mailboxExists
        if (!exists) return false
        for (const n of this.strs(t.names)) if (!(await exists(n))) return false
        return true
      }
      case 'specialuse_exists': {
        const f = this.env.specialUseExists
        if (!f) return false
        return f(t.mailbox === null ? null : this.str(t.mailbox), this.strs(t.uses))
      }
      case 'valid_ext_list': {
        const valid = this.env.validList
        return !!valid && this.strs(t.names).every((n) => valid(n))
      }
      case 'ihave':
        return t.result
      case 'environment': {
        const name = this.str(t.name).toLowerCase()
        const v = this.env.environment?.[name]
        if (v === undefined) return false
        return this.matchAny(t.match, [v], t.keys, t.pos)
      }
      case 'metadata': {
        const get = this.env.metadata
        if (!get) return false
        const v = await get(this.str(t.mailbox), this.str(t.annotation))
        if (v === null) return false
        return this.matchAny(t.match, [v], t.keys, t.pos)
      }
      case 'metadataexists': {
        const get = this.env.metadata
        if (!get) return false
        const mailbox = this.str(t.mailbox)
        for (const a of this.strs(t.annotations)) if ((await get(mailbox, a)) === null) return false
        return true
      }
      case 'servermetadata': {
        const get = this.env.metadata
        if (!get) return false
        const v = await get(null, this.str(t.annotation))
        if (v === null) return false
        return this.matchAny(t.match, [v], t.keys, t.pos)
      }
      case 'servermetadataexists': {
        const get = this.env.metadata
        if (!get) return false
        for (const a of this.strs(t.annotations)) if ((await get(null, a)) === null) return false
        return true
      }
    }
  }

  now(): number {
    return (this.env.now ?? Date.now)()
  }

  zoneFor(zone: Extract<Test, { test: 'date' }>['zone'], ms: number, text: string, pos: Position): number {
    if (zone.kind === 'zone') {
      const z = zoneMinutes(this.str(zone.zone))
      if (z === null) this.fail(`bad time zone "${this.str(zone.zone)}"`, pos)
      return z as number
    }
    if (zone.kind === 'original') return dateZone(text) ?? 0
    return (this.env.localZone ?? ((t: number) => -new Date(t).getTimezoneOffset()))(ms)
  }

  async duplicate(t: Extract<Test, { test: 'duplicate' }>): Promise<boolean> {
    // RFC 7352 §3.3: zero seconds means never a duplicate
    if (t.seconds === 0) return false
    let value: string
    if (t.source.kind === 'uniqueid') value = this.str(t.source.value)
    else {
      const name = this.str(t.source.name)
      // RFC 7352 §3.1: an invalid header name yields false, not an error
      const f = /^[!-9;-~]+$/.test(name) ? this.fields(name, null)[0] : undefined
      if (!f) return false
      value = fieldValue(f)
    }
    const id = createHash('sha256')
      .update(`${this.str(t.handle)}\u0000${value}`)
      .digest('hex')
    // RFC 7352 §3: only earlier executions count, so identical tests in one run agree
    const seen = (await this.env.duplicate?.(id)) ?? false
    if (!this.duplicates.some((d) => d.id === id))
      this.duplicates.push({ id, seconds: t.seconds, refresh: t.last || !seen })
    return seen
  }

  async bodyValues(transform: Extract<Test, { test: 'body' }>['transform']): Promise<(string | LargeText)[]> {
    const limit = this.limits.maxBodyValue
    if (transform.kind === 'raw') return [await this.msg.text(this.msg.bodyStart, this.msg.size, limit)]
    const out: (string | LargeText)[] = []
    const types = transform.kind === 'content' ? this.strs(transform.types).map((s) => s.toLowerCase()) : null
    const wanted = (p: MimePart) => {
      const ct = `${p.contentType.type}/${p.contentType.subtype}`
      if (!types) return p.contentType.type === 'text'
      return types.some((t) => {
        if (t === '') return true
        if (t.startsWith('/') || t.endsWith('/') || t.split('/').length > 2) return false
        return t.includes('/') ? t === ct : t === p.contentType.type
      })
    }
    for (const p of walkMimeParts(this.msg.root, true)) {
      if (!types) {
        if (p.contentType.type !== 'text') continue
        const text = await this.msg.decodedText(p, limit)
        if (p.contentType.subtype !== 'html') out.push(text)
        else out.push(htmlToText(typeof text === 'string' ? text : await text.prefix(limit)))
      } else if (wanted(p)) {
        if (p.contentType.type === 'multipart') out.push(...(await this.prologueEpilogue(p)))
        else if (p.message) out.push(await this.msg.text(p.message.header.start, p.message.header.end, limit))
        else out.push(await this.msg.decodedText(p, limit))
      }
    }
    return out
  }

  /** RFC 5173 §5.2: a multipart matches with its prologue and epilogue as two strings. */
  async prologueEpilogue(p: MimePart): Promise<(string | LargeText)[]> {
    const limit = this.limits.maxBodyValue
    const boundary = p.contentType.params.boundary
    const { start, end } = p.body
    const text = await this.msg.text(start, end, limit)
    if (!boundary) return [text]
    const delimiter = `--${boundary}`
    if (typeof text === 'string') {
      const first = text.indexOf(delimiter)
      const prologue = first < 0 ? text : text.slice(0, first)
      const close = text.lastIndexOf(`${delimiter}--`)
      let epilogue = ''
      if (close >= 0) {
        const after = text.indexOf('\n', close)
        epilogue = after < 0 ? '' : text.slice(after + 1)
      }
      return [prologue.replace(/\r?\n$/, ''), epilogue]
    }
    // the same cuts in bytes, decoded as the whole body would be
    const charset = (await text.isUtf8()) ? 'utf-8' : 'latin1'
    const bytes = (s: string) => Buffer.from(s, charset)
    const first = await this.msg.indexOf(bytes(delimiter), start, end)
    let prologueEnd = first < 0 ? end : first
    const tail = await this.msg.slice(Math.max(start, prologueEnd - 2), prologueEnd)
    if (tail.at(-1) === 0x0a) prologueEnd -= tail.at(-2) === 0x0d ? 2 : 1
    const close = await this.msg.indexOf(bytes(`${delimiter}--`), start, end, true)
    const after = close < 0 ? -1 : await this.msg.indexOf(bytes('\n'), close, end)
    return [
      await this.msg.text(start, prologueEnd, limit, charset),
      after < 0 ? '' : await this.msg.text(after + 1, end, limit, charset),
    ]
  }

  // --- commands

  async block(commands: readonly Command[]): Promise<void> {
    for (const c of commands) await this.command(c)
  }

  async command(c: Command): Promise<void> {
    this.step(c.pos)
    switch (c.command) {
      case 'if':
        for (const b of c.branches)
          if (b.test === null || (await this.test(b.test))) {
            await this.block(b.block)
            return
          }
        return
      case 'stop':
        throw new Stop()
      case 'return':
        throw new Return()
      case 'keep':
        this.implicitKeep = false
        this.add(
          { action: 'keep', flags: c.flags ? splitFlags(this.strs(c.flags)) : this.flags(FLAGS_VAR), implicit: false },
          c.pos,
        )
        return
      case 'discard':
        this.implicitKeep = false
        this.add({ action: 'discard' }, c.pos)
        return
      case 'fileinto': {
        if (!c.copy) this.implicitKeep = false
        const mailbox = this.str(c.mailbox)
        if (!validMailboxName(mailbox)) this.fail(`bad mailbox name "${mailbox}"`, c.pos)
        this.add(
          {
            action: 'fileinto',
            mailbox,
            flags: c.flags ? splitFlags(this.strs(c.flags)) : this.flags(FLAGS_VAR),
            create: c.create,
            specialUse: c.specialUse === null ? null : this.str(c.specialUse),
          },
          c.pos,
        )
        return
      }
      case 'redirect': {
        let notify: string | undefined
        if (c.notify !== null) {
          const parsed = normalizeNotify(this.str(c.notify))
          if (parsed === null) this.fail(`bad :notify value "${this.str(c.notify)}"`, c.pos)
          notify = parsed
        }
        let ret: 'FULL' | 'HDRS' | undefined
        if (c.ret !== null) {
          const parsed = normalizeRet(this.str(c.ret))
          if (parsed === null) this.fail(`bad :ret value "${this.str(c.ret)}"`, c.pos)
          ret = parsed
        }
        const addOne = (address: string) => {
          const lower = address.toLowerCase()
          const redirects = this.actions.filter((a) => a.action === 'redirect')
          if (redirects.some((a) => a.address.toLowerCase() === lower)) return
          if (redirects.length >= this.limits.maxRedirects) this.fail('too many redirects', c.pos)
          this.add(
            {
              action: 'redirect',
              address,
              copy: c.copy,
              ...(notify !== undefined && { notify }),
              ...(ret !== undefined && { ret }),
            },
            c.pos,
          )
        }
        if (c.list) {
          const raw = this.env.listValues ? await this.env.listValues(this.str(c.address)) : null
          if (!raw) return
          let any = false
          for (const entry of raw) {
            if (hasControl(entry)) continue
            const addr = entry.trim().replace(/^<(.*)>$/, '$1')
            if (!validAddress(addr)) continue
            addOne(addr)
            any = true
          }
          if (any && !c.copy) this.implicitKeep = false
          return
        }
        const raw = this.str(c.address)
        if (hasControl(raw)) this.fail(`bad redirect address "${raw}"`, c.pos)
        const address = raw.trim().replace(/^<(.*)>$/, '$1')
        if (!validAddress(address)) this.fail(`bad redirect address "${address}"`, c.pos)
        if (!c.copy) this.implicitKeep = false
        addOne(address)
        return
      }
      case 'reject':
      case 'ereject': {
        if (this.actions.some((a) => a.action === 'reject' || a.action === 'ereject'))
          this.fail('only one reject per message', c.pos)
        this.implicitKeep = false
        this.add({ action: c.command, reason: this.str(c.reason) }, c.pos)
        return
      }
      case 'vacation': {
        if (this.actions.some((a) => a.action === 'vacation')) this.fail('only one vacation per message', c.pos)
        const reason = this.str(c.reason)
        const subject = c.subject === null ? null : this.str(c.subject)
        const from = c.from === null ? null : this.str(c.from)
        const addresses = this.strs(c.addresses)
        // RFC 5230 §4.2: without :handle the arguments identify the response, before variable expansion
        const handle =
          c.handle === null
            ? createHash('sha256')
                .update(JSON.stringify([c.reason, c.subject, c.from, c.addresses, c.mime]))
                .digest('hex')
            : this.str(c.handle)
        this.add(
          { action: 'vacation', reason, seconds: c.seconds, subject, from, addresses, mime: c.mime, handle },
          c.pos,
        )
        return
      }
      case 'setflag':
      case 'addflag':
      case 'removeflag': {
        const name = c.variable ?? FLAGS_VAR
        const given = splitFlags(this.strs(c.flags))
        const current = c.command === 'setflag' ? [] : this.flags(name)
        let next: string[]
        if (c.command === 'removeflag') {
          const drop = new Set(given.map((f) => f.toLowerCase()))
          next = current.filter((f) => !drop.has(f.toLowerCase()))
        } else next = splitFlags([...current, ...given])
        this.assign(name, next.join(' '))
        return
      }
      case 'set':
        this.assign(c.name, applyModifiers(this.str(c.value), c.modifiers))
        return
      case 'notify': {
        const method = this.str(c.method)
        if (!validNotifyMethod(method, this.env.notifyMethods))
          this.fail(`unsupported notification method "${method}"`, c.pos)
        if (
          notifyScheme(method) === 'mailto' &&
          mailtoRecipients(method).length + mailtoCc(method).length > this.limits.maxNotifyRecipients
        )
          this.fail('too many notification recipients', c.pos)
        const importance = c.importance === null ? '2' : this.str(c.importance)
        if (!['1', '2', '3'].includes(importance)) this.fail(':importance must be 1, 2 or 3', c.pos)
        // RFC 5435 §3.8: duplicate notifications to one method are sent once
        if (this.actions.some((a) => a.action === 'notify' && a.method === method)) return
        this.add(
          {
            action: 'notify',
            method,
            from: c.from === null ? null : this.str(c.from),
            importance: importance as '1',
            options: this.strs(c.options),
            message: c.message === null ? null : this.str(c.message),
          },
          c.pos,
        )
        return
      }
      case 'addheader': {
        const name = this.str(c.name)
        if (!/^[!-9;-~]+$/.test(name)) this.fail(`bad header name "${name}"`, c.pos)
        const field: HeaderField = { name, raw: `${name}: ${encodeHeaderValue(this.str(c.value), name.length + 2)}` }
        this.headerBytes += field.raw.length + 2
        if (this.headerBytes > this.limits.maxEditedBytes) this.fail('edited message size limit reached', c.pos)
        const list = [...this.headers]
        if (c.last) list.push(field)
        else list.unshift(field)
        this.setHeaders(list)
        return
      }
      case 'deleteheader': {
        const name = this.str(c.name)
        if (!/^[!-9;-~]+$/.test(name)) this.fail(`bad header name "${name}"`, c.pos)
        if (PROTECTED.has(name.toLowerCase())) return
        const candidates = this.fields(name, c.index)
        const drop = new Set<HeaderField>()
        for (const f of candidates)
          if (!c.patterns || (await this.matchAny(c.match, [fieldValue(f)], c.patterns, c.pos))) drop.add(f)
        if (drop.size) this.setHeaders(this.headers.filter((f) => !drop.has(f)))
        return
      }
      case 'include':
        await this.include(c)
        return
      case 'global':
        for (const n of c.names) this.scope.globals.add(n)
        return
      case 'error':
        return this.fail(this.str(c.message), c.pos)
      case 'foreverypart': {
        const base = this.currentPart ?? this.msg.root
        const includeSelf = this.currentPart === null
        const prev = this.currentPart
        try {
          for (const part of walkMimeParts(base, includeSelf)) {
            this.step(c.pos)
            this.currentPart = part
            try {
              await this.block(c.block)
            } catch (e) {
              if (e instanceof Break) {
                if (e.name === null || e.name === c.name) break
                throw e
              }
              throw e
            }
          }
        } finally {
          this.currentPart = prev
        }
        return
      }
      case 'break':
        throw new Break(c.name)
      case 'replace': {
        const replacement = this.str(c.replacement)
        const subject = c.subject === null ? null : this.str(c.subject)
        const from = c.from === null ? null : this.str(c.from)
        if (this.currentPart === null || this.currentPart.section === '') {
          this.rootReplacement = { mime: c.mime, subject, from, replacement }
        } else {
          const p = this.currentPart
          const key = `${p.header.start}:${p.body.end}`
          const bytes = encodePartReplacement(replacement, c.mime)
          const prevBytes = this.partReplacements.get(key)?.bytes.byteLength ?? 0
          const nextTotal = this.replacementBytes - prevBytes + bytes.byteLength
          if (nextTotal > this.limits.maxEditedBytes) this.fail('edited message size limit reached', c.pos)
          this.replacementBytes = nextTotal
          this.partReplacements.set(key, { start: p.header.start, end: p.body.end, bytes })
        }
        return
      }
      case 'enclose': {
        this.encloseSpec = {
          subject: c.subject === null ? null : this.str(c.subject),
          headers: this.strs(c.headers),
          text: this.str(c.text),
        }
        return
      }
      case 'extracttext': {
        const p = this.currentPart as MimePart
        let text = ''
        if (p.contentType.type === 'text') {
          const value = await this.msg.decodedText(p, this.limits.maxBodyValue)
          // assign keeps at most maxVariableLength
          text =
            typeof value === 'string'
              ? value
              : await value.prefix(Math.min(c.first ?? Infinity, this.limits.maxVariableLength))
        }
        if (c.first !== null && text.length > c.first) text = text.slice(0, c.first)
        this.assign(c.variable, text)
        return
      }
    }
  }

  async include(c: Extract<Command, { command: 'include' }>): Promise<void> {
    const key = `${c.location}:${c.name}`
    if (c.once && this.included.has(key)) return
    if (this.chain.includes(key)) this.fail(`include loop through "${c.name}"`, c.pos)
    if (this.chain.length >= this.limits.maxIncludeDepth) this.fail('includes nested too deeply', c.pos)
    let script: CompiledScript | null
    try {
      script = this.env.include ? await this.env.include(c.name, c.location) : null
    } catch (e) {
      this.fail(`cannot include "${c.name}": ${(e as Error).message}`, c.pos)
    }
    if (!script) {
      if (c.optional) return
      this.fail(`included script "${c.name}" does not exist`, c.pos)
    }
    this.included.add(key)
    this.chain.push(key)
    const saved = { scope: this.scope, extensions: this.extensions }
    this.scope = { vars: new Map(), globals: new Set() }
    this.extensions = (script as CompiledScript).extensions
    try {
      await this.block((script as CompiledScript).commands)
    } catch (e) {
      if (!(e instanceof Return)) throw e
    } finally {
      this.scope = saved.scope
      this.extensions = saved.extensions
      this.chain.pop()
    }
  }

  setHeaders(fields: readonly HeaderField[]): void {
    this.headers = fields
    this.edited = true
  }

  add(a: SieveResultAction, pos: Position): void {
    if (this.actions.length >= this.limits.maxActions) this.fail('too many actions', pos)
    this.actions.push(a)
  }

  flags(name: string): string[] {
    return splitFlags([this.lookup(name, null)])
  }

  /** RFC 5429 §2.4 and RFC 5230 §4.7: reject excludes delivery and vacation. */
  checkConflicts(): void {
    const reject = this.actions.find((a) => a.action === 'reject' || a.action === 'ereject')
    if (!reject) return
    const other = this.actions.find((a) => ['keep', 'fileinto', 'redirect', 'vacation'].includes(a.action))
    if (other) this.fail(`${reject.action} cannot be combined with ${other.action}`, null)
  }
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

function fieldsIn(headers: readonly HeaderField[], name: string, index: IndexSpec | null): HeaderField[] {
  const lower = name.toLowerCase()
  const all = headers.filter((h) => h.name.toLowerCase() === lower)
  if (!index) return all
  const at = index.last ? all.length - index.index : index.index - 1
  const f = all[at]
  return f ? [f] : []
}

/** Whether a test compares the domain of an address in every spelling: not a relational match, nor a part without one. */
const spells = (m: MatchSpec, part: AddressPart): boolean =>
  m.match.type !== 'count' && m.match.type !== 'value' && (part === 'domain' || part === 'all')

function firstSeparator(localpart: string, separators: string): number {
  for (let i = 0; i < localpart.length; i++) if (separators.includes(localpart[i] as string)) return i
  return -1
}

function addressPartOf(a: ParsedAddress, part: AddressPart, separators: string): string | null {
  switch (part) {
    case 'all':
      return a.address
    case 'localpart':
      return a.localpart
    case 'domain':
      return a.domain
    case 'user': {
      const i = firstSeparator(a.localpart, separators)
      return i < 0 ? a.localpart : a.localpart.slice(0, i)
    }
    case 'detail': {
      // RFC 5233 §4: no separator means no detail, which matches nothing
      const i = firstSeparator(a.localpart, separators)
      return i < 0 ? null : a.localpart.slice(i + 1)
    }
  }
}

/** RFC 3501 flag: an atom, or a backslash and an atom; \Recent belongs to the server. */
const FLAG = /^\\?[!#$&'+-[^-z|}~]+$/

/**
 * RFC 5232 §3: flags are space-separated in each string; duplicates (case-insensitive) collapse and invalid flags are
 * ignored (§2.1).
 */
export function splitFlags(values: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const v of values)
    for (const f of v.split(' ')) {
      if (!FLAG.test(f) || f.toLowerCase() === '\\recent' || seen.has(f.toLowerCase())) continue
      seen.add(f.toLowerCase())
      out.push(f)
    }
  return out
}

/** RFC 5229 §4.1 (`:quoteregex` from the regex draft, `:encodeurl` from RFC 5435 §6). */
export function applyModifiers(value: string, modifiers: readonly SetModifier[]): string {
  let v = value
  for (const m of modifiers) {
    switch (m) {
      case 'length':
        v = String([...v].length)
        break
      case 'quotewildcard':
        v = v.replace(/[*?\\]/g, '\\$&')
        break
      case 'quoteregex':
        v = v.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&')
        break
      case 'encodeurl':
        v = encodeURIComponent(v).replace(
          /[!'()*]/g,
          (c) => `%${(c.codePointAt(0) as number).toString(16).toUpperCase()}`,
        )
        break
      case 'lower':
        v = v.toLowerCase()
        break
      case 'upper':
        v = v.toUpperCase()
        break
      case 'lowerfirst':
        v = v.charAt(0).toLowerCase() + v.slice(1)
        break
      case 'upperfirst':
        v = v.charAt(0).toUpperCase() + v.slice(1)
        break
    }
  }
  return v
}

const UNSAFE_NOTIFY_SCHEMES = new Set(['javascript', 'data', 'file', 'vbscript'])
const SCHEME_RE = /^[a-z][a-z0-9+.-]*$/

/** Extracts a valid lowercase RFC 3986 URI scheme, or null if absent/unsafe/control-char tainted. */
export function notifyScheme(uri: string): string | null {
  if (hasControl(uri)) return null
  const colon = uri.indexOf(':')
  if (colon <= 0) return null
  const scheme = uri.slice(0, colon).toLowerCase()
  if (!SCHEME_RE.test(scheme) || UNSAFE_NOTIFY_SCHEMES.has(scheme)) return null
  return scheme
}

export function lookupNotifyMethod(
  methods: Readonly<Record<string, NotifyMethodHandler>> | undefined,
  scheme: string,
): NotifyMethodHandler | undefined {
  if (!methods) return undefined
  const lower = scheme.toLowerCase()
  if (Object.hasOwn(methods, lower)) return methods[lower]
  for (const [k, v] of Object.entries(methods))
    if (k.toLowerCase() === lower || v.scheme.toLowerCase() === lower) return v
  return undefined
}

/** RFC 5435 / 5436: built-in `mailto:` with at least one valid recipient, or a registered custom handler. */
export function validNotifyMethod(uri: string, methods?: Readonly<Record<string, NotifyMethodHandler>>): boolean {
  const scheme = notifyScheme(uri)
  if (!scheme) return false
  if (SUPPORTED_NOTIFY.has(scheme)) return mailtoRecipients(uri).length > 0
  const handler = lookupNotifyMethod(methods, scheme)
  return !!handler && handler.validate(uri)
}

/** RFC 6068 recipients of a mailto URI: the path and every `to=` field. */
export function mailtoRecipients(uri: string): string[] {
  const rest = uri.slice(uri.indexOf(':') + 1)
  const q = rest.indexOf('?')
  const path = q < 0 ? rest : rest.slice(0, q)
  const out: string[] = []
  const add = (s: string) => {
    for (const part of s.split(',')) {
      let a: string
      try {
        a = decodeURIComponent(part).trim()
      } catch {
        continue
      }
      if (a && validAddress(a)) out.push(a)
    }
  }
  add(path)
  if (q >= 0)
    for (const pair of rest.slice(q + 1).split('&')) {
      const eq = pair.indexOf('=')
      if (eq > 0 && pair.slice(0, eq).toLowerCase() === 'to') add(pair.slice(eq + 1))
    }
  return out
}

/** URI headers of a mailto URI (RFC 6068), names lower-cased. */
export function uriHeaders(uri: string): Map<string, string> {
  const out = new Map<string, string>()
  const q = uri.indexOf('?')
  if (q < 0) return out
  for (const pair of uri.slice(q + 1).split('&')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    try {
      out.set(decodeURIComponent(pair.slice(0, eq)).toLowerCase(), decodeURIComponent(pair.slice(eq + 1)))
    } catch {
      // a malformed escape: the header is ignored
    }
  }
  return out
}

/** The Cc addresses of a mailto URI, as the notification is sent to them. */
export function mailtoCc(uri: string): string[] {
  const cc = uriHeaders(uri).get('cc')
  return cc === undefined ? [] : addressesOf(cc).map((a) => a.address)
}

/** RFC 5490 / RFC 3501: a mailbox name must be non-empty UTF-8 without control characters. */
function validMailboxName(name: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: mailbox names exclude exactly these
  return name.length > 0 && name.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(name)
}

/** Steps a comparison over `length` characters costs: one, and one more per 2^`shift` characters. */
const stepsFor = (length: number, shift: number) => 1 + (length >> shift)

/**
 * `:contains` of any key over a value read in windows, in one pass: each window is searched with the longest key's
 * length - 1 of the one before. `charge` is told each window's length.
 */
async function containsAny(
  comparator: ComparatorName,
  value: LargeText,
  keys: readonly string[],
  charge: (length: number) => void,
): Promise<boolean> {
  if (keys.includes('')) return true
  let keep = 0
  for (const k of keys) keep = Math.max(keep, k.length - 1)
  let tail = ''
  for await (const piece of value.pieces()) {
    charge(piece.length)
    const text = tail + fold(comparator, piece)
    if (keys.some((k) => text.includes(k))) return true
    tail = text.slice(Math.max(0, text.length - keep))
  }
  return false
}
