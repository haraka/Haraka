import {
  type Argument,
  type CommandNode,
  DEFAULT_PARSE_LIMITS,
  type ParseLimits,
  parseScript,
  type TestNode,
} from './ast.ts'
import type { Position } from './lexer.ts'
import { SieveSyntaxError } from './lexer.ts'
import {
  COMPARATORS,
  type ComparatorName,
  compileRegex,
  type Matcher,
  type MatchType,
  PatternError,
  RELATIONS,
  type Relation,
} from './match.ts'

/** Every capability this implementation knows; a deployment may offer a subset (`CompileOptions.extensions`). */
export const EXTENSIONS = [
  'fileinto',
  'reject',
  'ereject',
  'envelope',
  'encoded-character',
  'comparator-i;octet',
  'comparator-i;ascii-casemap',
  'comparator-i;ascii-numeric',
  'comparator-i;unicode-casemap',
  'imap4flags',
  'variables',
  'relational',
  'body',
  'vacation',
  'vacation-seconds',
  'copy',
  'mailbox',
  'special-use',
  'date',
  'index',
  'editheader',
  'include',
  'duplicate',
  'spamtest',
  'spamtestplus',
  'virustest',
  'regex',
  'subaddress',
  'enotify',
  'extlists',
  'ihave',
  'environment',
  'foreverypart',
  'mime',
  'replace',
  'enclose',
  'extracttext',
  'imapsieve',
  'mboxmetadata',
  'servermetadata',
  'redirect-dsn',
] as const

export type Extension = (typeof EXTENSIONS)[number]

/** RFC 6785 §3.5: capabilities permitted when a script runs on an IMAP event (no envelope, reject, or vacation). */
export const IMAPSIEVE_EXTENSIONS: readonly Extension[] = EXTENSIONS.filter(
  (e) => e !== 'reject' && e !== 'ereject' && e !== 'vacation' && e !== 'vacation-seconds' && e !== 'envelope',
)

/** A string as written: constant, or with `${…}` references when "variables" is in force. */
export type Str = string | Template

export interface Template {
  readonly parts: readonly (string | VariableRef)[]
}

export interface VariableRef {
  /** Lower-cased; digits for a match variable. */
  readonly name: string
  readonly namespace: 'global' | null
}

export type AddressPart = 'all' | 'localpart' | 'domain' | 'user' | 'detail'

export interface MatchSpec extends Matcher {}

export interface IndexSpec {
  readonly index: number
  readonly last: boolean
}

export type MimeHeaderOption =
  | { readonly kind: 'type' | 'subtype' | 'contenttype' }
  | { readonly kind: 'param'; readonly params: readonly Str[] }

export interface MimeSpec {
  readonly anychild: boolean
  readonly option: MimeHeaderOption | null
}

export interface MimePartSpec {
  readonly anychild: boolean
}

export type BodyTransform =
  | { readonly kind: 'raw' | 'text' }
  | { readonly kind: 'content'; readonly types: readonly Str[] }

export type DateZone =
  | { readonly kind: 'local' }
  | { readonly kind: 'original' }
  | { readonly kind: 'zone'; readonly zone: Str }

export type Test = { readonly pos: Position } & (
  | { readonly test: 'true' | 'false' }
  | { readonly test: 'not'; readonly operand: Test }
  | { readonly test: 'allof' | 'anyof'; readonly operands: readonly Test[] }
  | { readonly test: 'exists'; readonly headers: readonly Str[]; readonly mime: MimePartSpec | null }
  | { readonly test: 'size'; readonly over: boolean; readonly limit: number }
  | {
      readonly test: 'header'
      readonly match: MatchSpec
      readonly headers: readonly Str[]
      readonly keys: readonly Str[]
      readonly index: IndexSpec | null
      readonly mime: MimeSpec | null
    }
  | {
      readonly test: 'address'
      readonly match: MatchSpec
      readonly part: AddressPart
      readonly headers: readonly Str[]
      readonly keys: readonly Str[]
      readonly index: IndexSpec | null
      readonly mime: MimePartSpec | null
    }
  | {
      readonly test: 'envelope'
      readonly match: MatchSpec
      readonly part: AddressPart
      readonly parts: readonly Str[]
      readonly keys: readonly Str[]
    }
  | {
      readonly test: 'body'
      readonly match: MatchSpec
      readonly transform: BodyTransform
      readonly keys: readonly Str[]
    }
  | {
      readonly test: 'date'
      readonly match: MatchSpec
      readonly zone: DateZone
      readonly header: Str
      readonly datePart: Str
      readonly keys: readonly Str[]
      readonly index: IndexSpec | null
    }
  | {
      readonly test: 'currentdate'
      readonly match: MatchSpec
      readonly zone: DateZone
      readonly datePart: Str
      readonly keys: readonly Str[]
    }
  | {
      readonly test: 'string'
      readonly match: MatchSpec
      readonly sources: readonly Str[]
      readonly keys: readonly Str[]
    }
  | {
      readonly test: 'hasflag'
      readonly match: MatchSpec
      readonly variables: readonly string[] | null
      readonly keys: readonly Str[]
    }
  | {
      readonly test: 'duplicate'
      readonly handle: Str
      readonly source:
        | { readonly kind: 'header'; readonly name: Str }
        | { readonly kind: 'uniqueid'; readonly value: Str }
      readonly seconds: number | null
      readonly last: boolean
    }
  | { readonly test: 'spamtest'; readonly match: MatchSpec; readonly percent: boolean; readonly value: Str }
  | { readonly test: 'virustest'; readonly match: MatchSpec; readonly value: Str }
  | { readonly test: 'valid_notify_method'; readonly uris: readonly Str[] }
  | {
      readonly test: 'notify_method_capability'
      readonly match: MatchSpec
      readonly uri: Str
      readonly capability: Str
      readonly keys: readonly Str[]
    }
  | { readonly test: 'mailboxexists'; readonly names: readonly Str[] }
  | { readonly test: 'specialuse_exists'; readonly mailbox: Str | null; readonly uses: readonly Str[] }
  | { readonly test: 'valid_ext_list'; readonly names: readonly Str[] }
  | { readonly test: 'ihave'; readonly result: boolean }
  | { readonly test: 'environment'; readonly match: MatchSpec; readonly name: Str; readonly keys: readonly Str[] }
  | {
      readonly test: 'metadata'
      readonly match: MatchSpec
      readonly mailbox: Str
      readonly annotation: Str
      readonly keys: readonly Str[]
    }
  | { readonly test: 'metadataexists'; readonly mailbox: Str; readonly annotations: readonly Str[] }
  | {
      readonly test: 'servermetadata'
      readonly match: MatchSpec
      readonly annotation: Str
      readonly keys: readonly Str[]
    }
  | { readonly test: 'servermetadataexists'; readonly annotations: readonly Str[] }
)

export type SetModifier =
  | 'lower'
  | 'upper'
  | 'lowerfirst'
  | 'upperfirst'
  | 'quotewildcard'
  | 'quoteregex'
  | 'encodeurl'
  | 'length'

export type Command = { readonly pos: Position } & (
  | {
      readonly command: 'if'
      readonly branches: readonly { readonly test: Test | null; readonly block: readonly Command[] }[]
    }
  | { readonly command: 'stop' | 'discard' | 'return' }
  | { readonly command: 'keep'; readonly flags: readonly Str[] | null }
  | {
      readonly command: 'fileinto'
      readonly mailbox: Str
      readonly copy: boolean
      readonly create: boolean
      readonly flags: readonly Str[] | null
      readonly specialUse: Str | null
    }
  | {
      readonly command: 'redirect'
      readonly address: Str
      readonly copy: boolean
      readonly list: boolean
      readonly notify: Str | null
      readonly ret: Str | null
    }
  | { readonly command: 'reject' | 'ereject'; readonly reason: Str }
  | {
      readonly command: 'vacation'
      readonly reason: Str
      /** Seconds between replies to one sender; null for the default. */
      readonly seconds: number | null
      readonly subject: Str | null
      readonly from: Str | null
      readonly addresses: readonly Str[]
      readonly mime: boolean
      readonly handle: Str | null
    }
  | {
      readonly command: 'setflag' | 'addflag' | 'removeflag'
      readonly variable: string | null
      readonly flags: readonly Str[]
    }
  | { readonly command: 'set'; readonly name: string; readonly value: Str; readonly modifiers: readonly SetModifier[] }
  | {
      readonly command: 'notify'
      readonly method: Str
      readonly from: Str | null
      readonly importance: Str | null
      readonly options: readonly Str[]
      readonly message: Str | null
    }
  | { readonly command: 'addheader'; readonly last: boolean; readonly name: Str; readonly value: Str }
  | {
      readonly command: 'deleteheader'
      readonly index: IndexSpec | null
      readonly match: MatchSpec
      readonly name: Str
      readonly patterns: readonly Str[] | null
    }
  | {
      readonly command: 'include'
      readonly location: 'personal' | 'global'
      readonly once: boolean
      readonly optional: boolean
      readonly name: string
    }
  | { readonly command: 'global'; readonly names: readonly string[] }
  | { readonly command: 'error'; readonly message: Str }
  | { readonly command: 'foreverypart'; readonly name: string | null; readonly block: readonly Command[] }
  | { readonly command: 'break'; readonly name: string | null }
  | {
      readonly command: 'replace'
      readonly mime: boolean
      readonly subject: Str | null
      readonly from: Str | null
      readonly replacement: Str
    }
  | {
      readonly command: 'enclose'
      readonly subject: Str | null
      readonly headers: readonly Str[]
      readonly text: Str
    }
  | { readonly command: 'extracttext'; readonly first: number | null; readonly variable: string }
)

export interface CompiledScript {
  readonly commands: readonly Command[]
  readonly extensions: ReadonlySet<Extension>
  /** Every command and test node: a cheap size measure for the instruction budget. */
  readonly nodes: number
}

export interface CompileOptions {
  /** Capabilities the script may `require`; default every one in `EXTENSIONS`. */
  readonly extensions?: Iterable<string>
  readonly limits?: Partial<CompileLimits>
}

export interface CompileLimits extends ParseLimits {
  /** Bytes of UTF-8 source. */
  readonly maxScriptBytes: number
}

export const DEFAULT_COMPILE_LIMITS: CompileLimits = { ...DEFAULT_PARSE_LIMITS, maxScriptBytes: 1024 * 1024 }

export interface CompileError {
  readonly line: number
  readonly column: number
  readonly message: string
}

export type CompileResult =
  | { readonly ok: true; readonly script: CompiledScript }
  | { readonly ok: false; readonly error: CompileError }

/** Parses and checks a script (RFC 5228 §8, each extension's syntax); never throws. */
export function compile(source: string, opts: CompileOptions = {}): CompileResult {
  const limits = { ...DEFAULT_COMPILE_LIMITS, ...opts.limits }
  const available = new Set<string>(opts.extensions ?? EXTENSIONS)
  try {
    if (Buffer.byteLength(source) > limits.maxScriptBytes)
      throw new SieveSyntaxError(`script is larger than ${limits.maxScriptBytes} bytes`, { line: 1, column: 1 })
    const nodes = parseScript(source, limits)
    const c = new Compiler(available)
    const commands = c.commands(nodes, true)
    return { ok: true, script: { commands, extensions: c.required, nodes: c.nodes } }
  } catch (err) {
    if (err instanceof SieveSyntaxError) return { ok: false, error: { ...err.pos, message: err.message } }
    throw err
  }
}

type ArgType = 'string' | 'strings' | 'number'

interface TagSpec {
  readonly ext?: Extension
  readonly arg?: ArgType
  /** Tags of one group are mutually exclusive. */
  readonly group?: string
}

interface Spec {
  readonly ext?: Extension
  readonly tags?: Readonly<Record<string, TagSpec>>
  readonly positional: readonly ArgType[]
  /** Trailing positional arguments that may be left out. */
  readonly optional?: number
  /** Optional leading positional arguments (hasflag's variable list, specialuse_exists' mailbox). */
  readonly leadingOptional?: number
  readonly tests?: 'one' | 'list'
  readonly block?: boolean
}

type TagValue = true | string[] | number

interface Parsed {
  readonly tags: ReadonlyMap<string, TagValue>
  readonly groups: ReadonlyMap<string, string>
  readonly args: readonly (string[] | number | undefined)[]
}

const COMPARATOR: Record<string, TagSpec> = { comparator: { arg: 'string' } }
const MATCH: Record<string, TagSpec> = {
  is: { group: 'match' },
  contains: { group: 'match' },
  matches: { group: 'match' },
  regex: { group: 'match', ext: 'regex' },
  value: { group: 'match', ext: 'relational', arg: 'string' },
  count: { group: 'match', ext: 'relational', arg: 'string' },
  list: { group: 'match', ext: 'extlists' },
}
const ADDRESS_PART: Record<string, TagSpec> = {
  all: { group: 'address-part' },
  localpart: { group: 'address-part' },
  domain: { group: 'address-part' },
  user: { group: 'address-part', ext: 'subaddress' },
  detail: { group: 'address-part', ext: 'subaddress' },
}
const INDEX: Record<string, TagSpec> = { index: { ext: 'index', arg: 'number' }, last: { ext: 'index' } }
const MIME_BASE: Record<string, TagSpec> = { mime: { ext: 'mime' }, anychild: { ext: 'mime' } }
const MIME_HEADER: Record<string, TagSpec> = {
  ...MIME_BASE,
  type: { ext: 'mime', group: 'mime-opt' },
  subtype: { ext: 'mime', group: 'mime-opt' },
  contenttype: { ext: 'mime', group: 'mime-opt' },
  param: { ext: 'mime', group: 'mime-opt', arg: 'strings' },
}
const ZONE: Record<string, TagSpec> = {
  zone: { group: 'zone', arg: 'string' },
  originalzone: { group: 'zone' },
}
const MATCHING = { ...COMPARATOR, ...MATCH }

const TESTS: Readonly<Record<string, Spec>> = {
  true: { positional: [] },
  false: { positional: [] },
  not: { positional: [], tests: 'one' },
  allof: { positional: [], tests: 'list' },
  anyof: { positional: [], tests: 'list' },
  exists: { tags: MIME_BASE, positional: ['strings'] },
  size: { tags: { over: { group: 'size' }, under: { group: 'size' } }, positional: ['number'] },
  header: { tags: { ...MATCHING, ...INDEX, ...MIME_HEADER }, positional: ['strings', 'strings'] },
  address: { tags: { ...MATCHING, ...ADDRESS_PART, ...INDEX, ...MIME_BASE }, positional: ['strings', 'strings'] },
  envelope: { ext: 'envelope', tags: { ...MATCHING, ...ADDRESS_PART }, positional: ['strings', 'strings'] },
  body: {
    ext: 'body',
    tags: {
      ...MATCHING,
      raw: { group: 'transform' },
      text: { group: 'transform' },
      content: { group: 'transform', arg: 'strings' },
    },
    positional: ['strings'],
  },
  date: { ext: 'date', tags: { ...MATCHING, ...ZONE, ...INDEX }, positional: ['string', 'string', 'strings'] },
  currentdate: { ext: 'date', tags: { ...MATCHING, zone: { arg: 'string' } }, positional: ['string', 'strings'] },
  string: { ext: 'variables', tags: MATCHING, positional: ['strings', 'strings'] },
  hasflag: { ext: 'imap4flags', tags: MATCHING, positional: ['strings', 'strings'], leadingOptional: 1 },
  duplicate: {
    ext: 'duplicate',
    tags: {
      handle: { arg: 'string' },
      header: { arg: 'string', group: 'source' },
      uniqueid: { arg: 'string', group: 'source' },
      seconds: { arg: 'number' },
      last: {},
    },
    positional: [],
  },
  spamtest: { ext: 'spamtest', tags: { ...MATCHING, percent: { ext: 'spamtestplus' } }, positional: ['string'] },
  virustest: { ext: 'virustest', tags: MATCHING, positional: ['string'] },
  valid_notify_method: { ext: 'enotify', positional: ['strings'] },
  notify_method_capability: { ext: 'enotify', tags: MATCHING, positional: ['string', 'string', 'strings'] },
  mailboxexists: { ext: 'mailbox', positional: ['strings'] },
  specialuse_exists: { ext: 'special-use', positional: ['string', 'strings'], leadingOptional: 1 },
  valid_ext_list: { ext: 'extlists', positional: ['strings'] },
  ihave: { ext: 'ihave', positional: ['strings'] },
  environment: { ext: 'environment', tags: MATCHING, positional: ['string', 'strings'] },
  metadata: { ext: 'mboxmetadata', tags: MATCHING, positional: ['string', 'string', 'strings'] },
  metadataexists: { ext: 'mboxmetadata', positional: ['string', 'strings'] },
  servermetadata: { ext: 'servermetadata', tags: MATCHING, positional: ['string', 'strings'] },
  servermetadataexists: { ext: 'servermetadata', positional: ['strings'] },
}

const FLAGS: TagSpec = { ext: 'imap4flags', arg: 'strings' }

const COMMANDS: Readonly<Record<string, Spec>> = {
  stop: { positional: [] },
  keep: { tags: { flags: FLAGS }, positional: [] },
  discard: { positional: [] },
  redirect: {
    tags: {
      copy: { ext: 'copy' },
      list: { ext: 'extlists' },
      notify: { ext: 'redirect-dsn', arg: 'string' },
      ret: { ext: 'redirect-dsn', arg: 'string' },
    },
    positional: ['string'],
  },
  fileinto: {
    ext: 'fileinto',
    tags: {
      copy: { ext: 'copy' },
      create: { ext: 'mailbox' },
      flags: FLAGS,
      specialuse: { ext: 'special-use', arg: 'string' },
    },
    positional: ['string'],
  },
  reject: { ext: 'reject', positional: ['string'] },
  ereject: { ext: 'ereject', positional: ['string'] },
  vacation: {
    ext: 'vacation',
    tags: {
      days: { arg: 'number', group: 'period' },
      seconds: { arg: 'number', group: 'period', ext: 'vacation-seconds' },
      subject: { arg: 'string' },
      from: { arg: 'string' },
      addresses: { arg: 'strings' },
      mime: {},
      handle: { arg: 'string' },
    },
    positional: ['string'],
  },
  setflag: { ext: 'imap4flags', positional: ['string', 'strings'], leadingOptional: 1 },
  addflag: { ext: 'imap4flags', positional: ['string', 'strings'], leadingOptional: 1 },
  removeflag: { ext: 'imap4flags', positional: ['string', 'strings'], leadingOptional: 1 },
  set: {
    ext: 'variables',
    tags: {
      lower: { group: 'case' },
      upper: { group: 'case' },
      lowerfirst: { group: 'first' },
      upperfirst: { group: 'first' },
      quotewildcard: { group: 'quote' },
      quoteregex: { group: 'quote', ext: 'regex' },
      encodeurl: { group: 'quote', ext: 'enotify' },
      length: {},
    },
    positional: ['string', 'string'],
  },
  notify: {
    ext: 'enotify',
    tags: {
      from: { arg: 'string' },
      importance: { arg: 'string' },
      options: { arg: 'strings' },
      message: { arg: 'string' },
    },
    positional: ['string'],
  },
  addheader: { ext: 'editheader', tags: { last: {} }, positional: ['string', 'string'] },
  deleteheader: {
    ext: 'editheader',
    tags: { ...MATCHING, index: { arg: 'number' }, last: {} },
    positional: ['string', 'strings'],
    optional: 1,
  },
  include: {
    ext: 'include',
    tags: {
      personal: { group: 'location' },
      global: { group: 'location' },
      once: {},
      optional: {},
    },
    positional: ['string'],
  },
  return: { ext: 'include', positional: [] },
  global: { ext: 'include', positional: ['strings'] },
  error: { ext: 'ihave', positional: ['string'] },
  foreverypart: { ext: 'foreverypart', tags: { name: { arg: 'string' } }, positional: [], block: true },
  break: { ext: 'foreverypart', tags: { name: { arg: 'string' } }, positional: [] },
  replace: {
    ext: 'replace',
    tags: { mime: {}, subject: { arg: 'string' }, from: { arg: 'string' } },
    positional: ['string'],
  },
  enclose: {
    ext: 'enclose',
    tags: { subject: { arg: 'string' }, headers: { arg: 'strings' } },
    positional: ['string'],
  },
  extracttext: { ext: 'extracttext', tags: { first: { arg: 'number' } }, positional: ['string'] },
}

/** RFC 5229 §4.1: modifiers apply from the highest precedence down. */
const MODIFIER_ORDER: readonly SetModifier[] = [
  'length',
  'quotewildcard',
  'quoteregex',
  'encodeurl',
  'lower',
  'upper',
  'lowerfirst',
  'upperfirst',
]

const DATE_PARTS = new Set([
  'year',
  'month',
  'day',
  'date',
  'julian',
  'hour',
  'minute',
  'second',
  'time',
  'iso8601',
  'std11',
  'zone',
  'weekday',
])

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/
/** RFC 5322 field-name: printable US-ASCII except ":". */
const FIELD_NAME = /^[!-9;-~]+$/

const fail = (message: string, pos: Position): never => {
  throw new SieveSyntaxError(message, pos)
}

class Compiler {
  readonly available: ReadonlySet<string>
  readonly required = new Set<Extension>()
  readonly loops: (string | null)[] = []
  nodes = 0

  constructor(available: ReadonlySet<string>) {
    this.available = available
  }

  has(ext: Extension): boolean {
    return this.required.has(ext)
  }

  commands(nodes: readonly CommandNode[], top: boolean): Command[] {
    const out: Command[] = []
    let requires = top
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i] as CommandNode
      this.nodes++
      if (n.name === 'require') {
        if (!requires) fail('require must come before any other command', n.pos)
        this.require(n)
        continue
      }
      requires = false
      if (n.name === 'if') {
        const branches: { test: Test | null; block: readonly Command[] }[] = [this.branch(n)]
        while (nodes[i + 1]?.name === 'elsif' || nodes[i + 1]?.name === 'else') {
          const b = nodes[++i] as CommandNode
          this.nodes++
          branches.push(this.branch(b))
          if (b.name === 'else') break
        }
        out.push({ command: 'if', branches, pos: n.pos })
        continue
      }
      if (n.name === 'elsif' || n.name === 'else') fail(`${n.name} without a preceding if`, n.pos)
      out.push(this.command(n))
    }
    return out
  }

  require(n: CommandNode): void {
    if (n.block) fail('require takes no block', n.pos)
    if (n.tests.length || n.args.length !== 1 || n.args[0]?.kind !== 'strings')
      fail('require takes one string list', n.pos)
    for (const cap of (n.args[0] as Extract<Argument, { kind: 'strings' }>).values) {
      const name = cap.toLowerCase()
      if (!this.available.has(name)) fail(`unsupported extension "${cap}"`, n.pos)
      this.required.add(name as Extension)
      // RFC 5230 §4 and RFC 6131 §2: vacation-seconds implies vacation; spamtestplus implies spamtest
      if (name === 'vacation-seconds') this.required.add('vacation')
      if (name === 'spamtestplus') this.required.add('spamtest')
    }
  }

  branch(n: CommandNode): { test: Test | null; block: readonly Command[] } {
    if (n.args.length) fail(`${n.name} takes no arguments`, n.pos)
    if (!n.block) fail(`${n.name} needs a block`, n.pos)
    if (n.name === 'else') {
      if (n.tests.length) fail('else takes no test', n.pos)
      return { test: null, block: this.commands(n.block as CommandNode[], false) }
    }
    if (n.tests.length !== 1) fail(`${n.name} needs exactly one test`, n.pos)
    const t = n.tests[0] as TestNode
    // RFC 5463 §4: the block of an ihave that is true may use what it tested for, even without a require
    if (t.name === 'ihave' && this.has('ihave')) {
      const test = this.test(t) as Extract<Test, { test: 'ihave' }>
      if (!test.result) return { test, block: [] }
      const before = new Set(this.required)
      for (const cap of this.strings(t.args[0] as Argument)) this.required.add(cap.toLowerCase() as Extension)
      const block = this.commands(n.block as CommandNode[], false)
      this.required.clear()
      for (const e of before) this.required.add(e)
      return { test, block }
    }
    return { test: this.test(t), block: this.commands(n.block as CommandNode[], false) }
  }

  /** Splits arguments into tags and positionals against the spec. */
  parse(n: TestNode, spec: Spec, kind: 'command' | 'test'): Parsed {
    if (spec.ext && !this.has(spec.ext)) fail(`${kind} ${n.name} needs require "${spec.ext}"`, n.pos)
    const tags = new Map<string, TagValue>()
    const groups = new Map<string, string>()
    const rest: Argument[] = []
    for (let i = 0; i < n.args.length; i++) {
      const a = n.args[i] as Argument
      if (a.kind !== 'tag') {
        rest.push(a)
        continue
      }
      if (rest.length) fail(`tag :${a.name} after positional arguments of ${n.name}`, a.pos)
      const t = spec.tags?.[a.name]
      if (!t) fail(`unknown tag :${a.name} for ${n.name}`, a.pos)
      const tag = t as TagSpec
      if (tag.ext && !this.has(tag.ext)) fail(`:${a.name} needs require "${tag.ext}"`, a.pos)
      if (tags.has(a.name)) fail(`:${a.name} given twice`, a.pos)
      if (tag.group) {
        const other = groups.get(tag.group)
        if (other) fail(`:${a.name} and :${other} cannot be combined`, a.pos)
        groups.set(tag.group, a.name)
      }
      if (!tag.arg) {
        tags.set(a.name, true)
        continue
      }
      const v = n.args[++i]
      if (!v || v.kind === 'tag') fail(`:${a.name} needs an argument`, a.pos)
      tags.set(a.name, this.value(v as Argument, tag.arg, `:${a.name}`))
    }
    const want = spec.positional
    const min = want.length - (spec.optional ?? 0) - (spec.leadingOptional ?? 0)
    if (rest.length < min || rest.length > want.length)
      fail(`${n.name} takes ${want.length === min ? want.length : `${min} to ${want.length}`} arguments`, n.pos)
    const offset = spec.leadingOptional && rest.length < want.length ? want.length - rest.length : 0
    const args: (string[] | number | undefined)[] = want.map(() => undefined)
    rest.forEach((a, i) => {
      args[i + offset] = this.value(a, want[i + offset] as ArgType, n.name)
    })
    if (spec.tests === 'one' && n.tests.length !== 1) fail(`${n.name} needs one test`, n.pos)
    if (spec.tests === 'list' && n.tests.length === 0) fail(`${n.name} needs a test list`, n.pos)
    if (!spec.tests && n.tests.length) fail(`${n.name} takes no test`, n.pos)
    return { tags, groups, args }
  }

  value(a: Argument, type: ArgType, what: string): string[] | number {
    if (type === 'number') {
      if (a.kind !== 'number') fail(`${what} needs a number`, a.pos)
      return (a as Extract<Argument, { kind: 'number' }>).value
    }
    if (a.kind !== 'strings') fail(`${what} needs a string${type === 'strings' ? ' list' : ''}`, a.pos)
    const s = a as Extract<Argument, { kind: 'strings' }>
    if (type === 'string' && s.list && s.values.length !== 1) fail(`${what} needs a single string`, a.pos)
    return s.values.map((v) => (this.has('encoded-character') ? decodeEncoded(v, a.pos) : v))
  }

  strings(a: Argument): readonly string[] {
    return (a as Extract<Argument, { kind: 'strings' }>).values
  }

  str(value: string, pos: Position): Str {
    return this.has('variables') ? template(value, pos, this.has('include')) : value
  }

  strs(values: readonly string[] | undefined, pos: Position): Str[] {
    return (values ?? []).map((v) => this.str(v, pos))
  }

  constant(values: string[] | number | undefined): string {
    return (values as string[])[0] as string
  }

  matcher(p: Parsed, pos: Position): MatchSpec {
    const name = p.tags.has('comparator')
      ? this.constant(p.tags.get('comparator') as string[]).toLowerCase()
      : 'i;ascii-casemap'
    if (!COMPARATORS.includes(name as ComparatorName)) fail(`unknown comparator "${name}"`, pos)
    const comparator = name as ComparatorName
    if (
      p.tags.has('comparator') &&
      comparator !== 'i;octet' &&
      comparator !== 'i;ascii-casemap' &&
      !this.has(`comparator-${comparator}` as Extension)
    )
      fail(`comparator "${comparator}" needs require "comparator-${comparator}"`, pos)
    const type = p.groups.get('match') ?? 'is'
    let match: MatchType
    if (type === 'value' || type === 'count') {
      const relation = this.constant(p.tags.get(type) as string[]).toLowerCase()
      if (!RELATIONS.includes(relation as Relation)) fail(`unknown relational operator "${relation}"`, pos)
      match = { type, relation: relation as Relation }
    } else match = { type: type as 'is' }
    // RFC 4790 §9.1: i;ascii-numeric has equality and ordering only
    if (comparator === 'i;ascii-numeric' && ['contains', 'matches', 'regex'].includes(type))
      fail(`comparator i;ascii-numeric cannot do :${type}`, pos)
    return { comparator, match }
  }

  /** Regex keys without variables compile now, so a bad pattern is a syntax error (draft-ietf-sieve-regex §4). */
  checkKeys(m: MatchSpec, keys: readonly Str[], pos: Position): void {
    if (m.match.type !== 'regex') return
    for (const k of keys) {
      if (typeof k !== 'string') continue
      try {
        compileRegex(k, m.comparator !== 'i;octet')
      } catch (err) {
        if (err instanceof PatternError) fail(`bad regular expression: ${err.message}`, pos)
        throw err
      }
    }
  }

  index(p: Parsed, pos: Position): IndexSpec | null {
    const index = p.tags.get('index') as number | undefined
    if (index === undefined) {
      if (p.tags.has('last')) fail(':last needs :index', pos)
      return null
    }
    if (index < 1) fail(':index starts at 1', pos)
    return { index, last: p.tags.has('last') }
  }

  mimePart(p: Parsed, pos: Position): MimePartSpec | null {
    if (!p.tags.has('mime')) {
      if (p.tags.has('anychild')) fail(':anychild needs :mime', pos)
      return null
    }
    return { anychild: p.tags.has('anychild') }
  }

  mimeHeader(p: Parsed, pos: Position): MimeSpec | null {
    const opt = p.groups.get('mime-opt')
    if (!p.tags.has('mime')) {
      if (p.tags.has('anychild')) fail(':anychild needs :mime', pos)
      if (opt) fail(`:${opt} needs :mime`, pos)
      return null
    }
    let option: MimeHeaderOption | null = null
    if (opt === 'param') option = { kind: 'param', params: this.strs(p.tags.get('param') as string[], pos) }
    else if (opt) option = { kind: opt as 'type' | 'subtype' | 'contenttype' }
    return { anychild: p.tags.has('anychild'), option }
  }

  zone(p: Parsed, pos: Position): DateZone {
    if (p.tags.has('originalzone')) return { kind: 'original' }
    const z = p.tags.get('zone') as string[] | undefined
    if (!z) return { kind: 'local' }
    const zone = this.str(z[0] as string, pos)
    if (typeof zone === 'string' && !/^[+-]\d{4}$/.test(zone)) fail(`bad time zone "${zone}"`, pos)
    return { kind: 'zone', zone }
  }

  datePart(value: string, pos: Position): Str {
    const part = this.str(value, pos)
    if (typeof part === 'string' && !DATE_PARTS.has(part.toLowerCase())) fail(`unknown date part "${part}"`, pos)
    return part
  }

  test(n: TestNode): Test {
    this.nodes++
    const spec = TESTS[n.name]
    if (!spec) fail(`unknown test "${n.name}"`, n.pos)
    const p = this.parse(n, spec as Spec, 'test')
    const pos = n.pos
    const [a0, a1, a2] = p.args as (string[] | undefined)[]
    switch (n.name) {
      case 'true':
      case 'false':
        return { test: n.name, pos }
      case 'not':
        return { test: 'not', operand: this.test(n.tests[0] as TestNode), pos }
      case 'allof':
      case 'anyof':
        return { test: n.name, operands: n.tests.map((t) => this.test(t)), pos }
      case 'exists':
        return { test: 'exists', headers: this.strs(a0, pos), mime: this.mimePart(p, pos), pos }
      case 'size':
        if (!p.groups.has('size')) fail('size needs :over or :under', pos)
        return { test: 'size', over: p.tags.has('over'), limit: p.args[0] as number, pos }
      case 'header':
      case 'address': {
        const match = this.matcher(p, pos)
        const keys = this.strs(a1, pos)
        this.checkKeys(match, keys, pos)
        const headers = this.strs(a0, pos)
        const index = this.index(p, pos)
        if (n.name === 'header')
          return { test: 'header', match, headers, keys, index, mime: this.mimeHeader(p, pos), pos }
        return { test: 'address', match, part: addressPart(p), headers, keys, index, mime: this.mimePart(p, pos), pos }
      }
      case 'envelope': {
        const match = this.matcher(p, pos)
        const keys = this.strs(a1, pos)
        this.checkKeys(match, keys, pos)
        const parts = this.strs(a0, pos)
        for (const part of parts)
          if (typeof part === 'string' && !['from', 'to', 'auth'].includes(part.toLowerCase()))
            fail(`unknown envelope part "${part}"`, pos)
        return { test: 'envelope', match, part: addressPart(p), parts, keys, pos }
      }
      case 'body': {
        const match = this.matcher(p, pos)
        const keys = this.strs(a0, pos)
        this.checkKeys(match, keys, pos)
        const t = p.groups.get('transform') ?? 'text'
        const transform: BodyTransform =
          t === 'content'
            ? { kind: 'content', types: this.strs(p.tags.get('content') as string[], pos) }
            : { kind: t as 'raw' }
        return { test: 'body', match, transform, keys, pos }
      }
      case 'date': {
        const match = this.matcher(p, pos)
        const keys = this.strs(a2, pos)
        this.checkKeys(match, keys, pos)
        return {
          test: 'date',
          match,
          zone: this.zone(p, pos),
          header: this.str(this.constant(a0), pos),
          datePart: this.datePart(this.constant(a1), pos),
          keys,
          index: this.index(p, pos),
          pos,
        }
      }
      case 'currentdate': {
        const match = this.matcher(p, pos)
        const keys = this.strs(a1, pos)
        this.checkKeys(match, keys, pos)
        return {
          test: 'currentdate',
          match,
          zone: this.zone(p, pos),
          datePart: this.datePart(this.constant(a0), pos),
          keys,
          pos,
        }
      }
      case 'string': {
        const match = this.matcher(p, pos)
        const keys = this.strs(a1, pos)
        this.checkKeys(match, keys, pos)
        return { test: 'string', match, sources: this.strs(a0, pos), keys, pos }
      }
      case 'hasflag': {
        const match = this.matcher(p, pos)
        const keys = this.strs(a1, pos)
        this.checkKeys(match, keys, pos)
        if (a0 && !this.has('variables')) fail('hasflag with a variable list needs require "variables"', pos)
        const variables = a0 ? a0.map((v) => variableName(v, pos)) : null
        return { test: 'hasflag', match, variables, keys, pos }
      }
      case 'duplicate': {
        const header = p.tags.get('header') as string[] | undefined
        const uniqueid = p.tags.get('uniqueid') as string[] | undefined
        const handle = p.tags.get('handle') as string[] | undefined
        return {
          test: 'duplicate',
          handle: this.str(handle?.[0] ?? '', pos),
          source: uniqueid
            ? { kind: 'uniqueid', value: this.str(uniqueid[0] as string, pos) }
            : { kind: 'header', name: this.str(header?.[0] ?? 'Message-ID', pos) },
          seconds: (p.tags.get('seconds') as number | undefined) ?? null,
          last: p.tags.has('last'),
          pos,
        }
      }
      case 'spamtest':
      case 'virustest': {
        const match = this.matcher(p, pos)
        const value = this.str(this.constant(a0), pos)
        if (n.name === 'virustest') return { test: 'virustest', match, value, pos }
        return { test: 'spamtest', match, percent: p.tags.has('percent'), value, pos }
      }
      case 'valid_notify_method':
        return { test: 'valid_notify_method', uris: this.strs(a0, pos), pos }
      case 'notify_method_capability': {
        const match = this.matcher(p, pos)
        const keys = this.strs(a2, pos)
        this.checkKeys(match, keys, pos)
        return {
          test: 'notify_method_capability',
          match,
          uri: this.str(this.constant(a0), pos),
          capability: this.str(this.constant(a1), pos),
          keys,
          pos,
        }
      }
      case 'mailboxexists':
        return { test: 'mailboxexists', names: this.strs(a0, pos), pos }
      case 'specialuse_exists':
        return {
          test: 'specialuse_exists',
          mailbox: a0 ? this.str(this.constant(a0), pos) : null,
          uses: this.strs(a1, pos),
          pos,
        }
      case 'valid_ext_list':
        return { test: 'valid_ext_list', names: this.strs(a0, pos), pos }
      case 'ihave':
        return { test: 'ihave', result: (a0 as string[]).every((c) => this.available.has(c.toLowerCase())), pos }
      case 'metadata': {
        const match = this.matcher(p, pos)
        const keys = this.strs(a2, pos)
        this.checkKeys(match, keys, pos)
        return {
          test: 'metadata',
          match,
          mailbox: this.str(this.constant(a0), pos),
          annotation: this.str(this.constant(a1), pos),
          keys,
          pos,
        }
      }
      case 'metadataexists':
        return {
          test: 'metadataexists',
          mailbox: this.str(this.constant(a0), pos),
          annotations: this.strs(a1, pos),
          pos,
        }
      case 'servermetadata': {
        const match = this.matcher(p, pos)
        const keys = this.strs(a1, pos)
        this.checkKeys(match, keys, pos)
        return { test: 'servermetadata', match, annotation: this.str(this.constant(a0), pos), keys, pos }
      }
      case 'servermetadataexists':
        return { test: 'servermetadataexists', annotations: this.strs(a0, pos), pos }
      default: {
        const match = this.matcher(p, pos)
        const keys = this.strs(a1, pos)
        this.checkKeys(match, keys, pos)
        return { test: 'environment', match, name: this.str(this.constant(a0), pos), keys, pos }
      }
    }
  }

  command(n: CommandNode): Command {
    const spec = COMMANDS[n.name]
    if (!spec) return fail(`unknown command "${n.name}"`, n.pos)
    if (spec.block) {
      if (!n.block) fail(`${n.name} needs a block`, n.pos)
    } else if (n.block) fail(`${n.name} takes no block`, n.pos)
    const p = this.parse(n, spec as Spec, 'command')
    const pos = n.pos
    const [a0, a1] = p.args as (string[] | undefined)[]
    const flags = () => (p.tags.has('flags') ? this.strs(p.tags.get('flags') as string[], pos) : null)
    switch (n.name) {
      case 'stop':
      case 'discard':
      case 'return':
        return { command: n.name, pos }
      case 'keep':
        return { command: 'keep', flags: flags(), pos }
      case 'fileinto': {
        const use = p.tags.get('specialuse') as string[] | undefined
        return {
          command: 'fileinto',
          mailbox: this.str(this.constant(a0), pos),
          copy: p.tags.has('copy'),
          create: p.tags.has('create'),
          flags: flags(),
          specialUse: use ? this.str(use[0] as string, pos) : null,
          pos,
        }
      }
      case 'redirect': {
        const list = p.tags.has('list')
        const address = this.str(this.constant(a0), pos)
        if (!list && typeof address === 'string' && !validAddress(address))
          fail(`bad redirect address "${address}"`, pos)
        const rawNotify = p.tags.get('notify') as string[] | undefined
        const notify = rawNotify ? this.str(rawNotify[0] as string, pos) : null
        let normalizedNotify: Str | null = notify
        if (typeof notify === 'string') {
          const parsed = normalizeNotify(notify)
          if (parsed === null) fail(`bad :notify value "${notify}"`, pos)
          normalizedNotify = parsed
        }
        const rawRet = p.tags.get('ret') as string[] | undefined
        const ret = rawRet ? this.str(rawRet[0] as string, pos) : null
        let normalizedRet: Str | null = ret
        if (typeof ret === 'string') {
          const parsed = normalizeRet(ret)
          if (parsed === null) fail(`bad :ret value "${ret}"`, pos)
          normalizedRet = parsed
        }
        return {
          command: 'redirect',
          address,
          copy: p.tags.has('copy'),
          list,
          notify: normalizedNotify,
          ret: normalizedRet,
          pos,
        }
      }
      case 'reject':
      case 'ereject':
        return { command: n.name, reason: this.str(this.constant(a0), pos), pos }
      case 'vacation': {
        const one = (tag: string) => {
          const v = p.tags.get(tag) as string[] | undefined
          return v ? this.str(v[0] as string, pos) : null
        }
        const days = p.tags.get('days') as number | undefined
        const seconds = p.tags.get('seconds') as number | undefined
        return {
          command: 'vacation',
          reason: this.str(this.constant(a0), pos),
          // RFC 5230 §4.1: the minimum period is one day
          seconds: seconds ?? (days === undefined ? null : Math.max(1, days) * 86_400),
          subject: one('subject'),
          from: one('from'),
          addresses: this.strs(p.tags.get('addresses') as string[] | undefined, pos),
          mime: p.tags.has('mime'),
          handle: one('handle'),
          pos,
        }
      }
      case 'setflag':
      case 'addflag':
      case 'removeflag': {
        if (a0 && !this.has('variables')) fail(`${n.name} with a variable name needs require "variables"`, pos)
        return {
          command: n.name,
          variable: a0 ? variableName(this.constant(a0), pos) : null,
          flags: this.strs(a1, pos),
          pos,
        }
      }
      case 'set': {
        const name = this.constant(a0)
        if (!IDENTIFIER.test(name) && !(this.has('include') && /^global\.[A-Za-z_][A-Za-z0-9_]*$/i.test(name)))
          fail(`bad variable name "${name}"`, pos)
        const modifiers = MODIFIER_ORDER.filter((m) => p.tags.has(m))
        return { command: 'set', name: name.toLowerCase(), value: this.str(this.constant(a1), pos), modifiers, pos }
      }
      case 'notify': {
        const one = (tag: string) => {
          const v = p.tags.get(tag) as string[] | undefined
          return v ? this.str(v[0] as string, pos) : null
        }
        const importance = one('importance')
        if (typeof importance === 'string' && !['1', '2', '3'].includes(importance))
          fail(':importance must be "1", "2" or "3"', pos)
        return {
          command: 'notify',
          method: this.str(this.constant(a0), pos),
          from: one('from'),
          importance,
          options: this.strs(p.tags.get('options') as string[] | undefined, pos),
          message: one('message'),
          pos,
        }
      }
      case 'addheader': {
        const name = this.str(this.constant(a0), pos)
        if (typeof name === 'string' && !FIELD_NAME.test(name)) fail(`bad header name "${name}"`, pos)
        return { command: 'addheader', last: p.tags.has('last'), name, value: this.str(this.constant(a1), pos), pos }
      }
      case 'deleteheader': {
        const name = this.str(this.constant(a0), pos)
        if (typeof name === 'string' && !FIELD_NAME.test(name)) fail(`bad header name "${name}"`, pos)
        const match = this.matcher(p, pos)
        const patterns = a1 ? this.strs(a1, pos) : null
        if (patterns) this.checkKeys(match, patterns, pos)
        return { command: 'deleteheader', index: this.index(p, pos), match, name, patterns, pos }
      }
      case 'include': {
        const name = this.constant(a0)
        if (!validScriptName(name)) fail(`bad script name "${name}"`, pos)
        return {
          command: 'include',
          location: p.tags.has('global') ? 'global' : 'personal',
          once: p.tags.has('once'),
          optional: p.tags.has('optional'),
          name,
          pos,
        }
      }
      case 'global':
        if (!this.has('variables')) fail('global needs require "variables"', pos)
        return { command: 'global', names: (a0 as string[]).map((v) => variableName(v, pos)), pos }
      case 'foreverypart': {
        const raw = p.tags.get('name') as string[] | undefined
        const name = raw ? (raw[0] as string) : null
        this.loops.push(name)
        try {
          return { command: 'foreverypart', name, block: this.commands(n.block as CommandNode[], false), pos }
        } finally {
          this.loops.pop()
        }
      }
      case 'break': {
        if (this.loops.length === 0) fail('break must be inside foreverypart', pos)
        const raw = p.tags.get('name') as string[] | undefined
        const name = raw ? (raw[0] as string) : null
        if (name !== null && !this.loops.includes(name)) fail(`unknown foreverypart name "${name}"`, pos)
        return { command: 'break', name, pos }
      }
      case 'replace': {
        const one = (tag: string) => {
          const v = p.tags.get(tag) as string[] | undefined
          return v ? this.str(v[0] as string, pos) : null
        }
        return {
          command: 'replace',
          mime: p.tags.has('mime'),
          subject: one('subject'),
          from: one('from'),
          replacement: this.str(this.constant(a0), pos),
          pos,
        }
      }
      case 'enclose': {
        const sub = p.tags.get('subject') as string[] | undefined
        return {
          command: 'enclose',
          subject: sub ? this.str(sub[0] as string, pos) : null,
          headers: this.strs(p.tags.get('headers') as string[] | undefined, pos),
          text: this.str(this.constant(a0), pos),
          pos,
        }
      }
      case 'extracttext': {
        if (!this.has('variables')) fail('extracttext needs require "variables"', pos)
        if (this.loops.length === 0) fail('extracttext must be inside foreverypart', pos)
        const name = this.constant(a0)
        if (!IDENTIFIER.test(name) && !(this.has('include') && /^global\.[A-Za-z_][A-Za-z0-9_]*$/i.test(name)))
          fail(`bad variable name "${name}"`, pos)
        return {
          command: 'extracttext',
          first: (p.tags.get('first') as number | undefined) ?? null,
          variable: name.toLowerCase(),
          pos,
        }
      }
      default:
        return { command: 'error', message: this.str(this.constant(a0), pos), pos }
    }
  }
}

function addressPart(p: Parsed): AddressPart {
  return (p.groups.get('address-part') ?? 'all') as AddressPart
}

function variableName(name: string, pos: Position): string {
  if (!IDENTIFIER.test(name)) fail(`bad variable name "${name}"`, pos)
  return name.toLowerCase()
}

/** RFC 5228 §4.2: a redirect target is an RFC 5322 addr-spec; checked loosely, the outbound queue checks the rest. */
export function validAddress(address: string): boolean {
  return /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+$/.test(address)
}

const NOTIFY_TOKENS = new Set(['SUCCESS', 'FAILURE', 'DELAY'])

/** RFC 6009 §4.1 / RFC 3461 §4.1: `NEVER` or comma-separated `SUCCESS`/`FAILURE`/`DELAY`, normalized to uppercase. */
export function normalizeNotify(value: string): string | null {
  const parts = value.split(',').map((s) => s.trim().toUpperCase())
  if (parts.length === 1 && parts[0] === 'NEVER') return 'NEVER'
  if (parts.length === 0 || new Set(parts).size !== parts.length || !parts.every((p) => NOTIFY_TOKENS.has(p)))
    return null
  return parts.join(',')
}

/** RFC 6009 §4.2 / RFC 3461 §4.3: `FULL` or `HDRS`, normalized to uppercase. */
export function normalizeRet(value: string): 'FULL' | 'HDRS' | null {
  const upper = value.trim().toUpperCase()
  return upper === 'FULL' || upper === 'HDRS' ? upper : null
}

/** RFC 5804 §1.6: names are non-empty UTF-8 without control characters (and no "/", which RFC 6609 reserves). */
export function validScriptName(name: string): boolean {
  if (name.length === 0 || name.length > 512) return false
  // biome-ignore lint/suspicious/noControlCharactersInRegex: RFC 5804 forbids exactly these
  return !/[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029/]/.test(name)
}

/** RFC 5229 §3: `${name}`, `${global.name}` (RFC 6609) and `${0}`…; anything else stays literal. */
export function template(value: string, pos: Position, include: boolean): Str {
  if (!value.includes('${')) return value
  const parts: (string | VariableRef)[] = []
  const re = /\$\{(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*|[0-9]+)\}/g
  let last = 0
  let refs = 0
  for (let m = re.exec(value); m; m = re.exec(value)) {
    const [whole, ns, name] = m as unknown as [string, string | undefined, string]
    let namespace: VariableRef['namespace'] = null
    if (ns !== undefined) {
      if (/^[0-9]/.test(name)) continue
      if (ns.toLowerCase() !== 'global' || !include) fail(`unknown variable namespace "${ns}"`, pos)
      namespace = 'global'
    }
    if (m.index > last) parts.push(value.slice(last, m.index))
    parts.push({ name: /^[0-9]+$/.test(name) ? String(Number(name)) : name.toLowerCase(), namespace })
    refs++
    last = m.index + whole.length
  }
  if (!refs) return value
  if (last < value.length) parts.push(value.slice(last))
  return { parts }
}

/** RFC 5228 §2.4.2.4 `${hex:…}` and `${unicode:…}`; a malformed sequence stays as written. */
export function decodeEncoded(value: string, pos: Position): string {
  if (!value.includes('${')) return value
  return value.replace(/\$\{(hex|unicode):([\s0-9A-Fa-f]*)\}/gi, (whole, kind: string, body: string) => {
    const items = body
      .trim()
      .split(/[ \t\r\n]+/)
      .filter(Boolean)
    if (kind.toLowerCase() === 'hex') {
      if (!items.every((h) => /^([0-9A-Fa-f]{2})+$/.test(h))) return whole
      const bytes = Buffer.from(items.join(''), 'hex')
      return new TextDecoder().decode(bytes)
    }
    if (!items.every((h) => /^[0-9A-Fa-f]{1,6}$/.test(h))) return whole
    return items
      .map((h) => {
        const cp = Number.parseInt(h, 16)
        if ((cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) fail(`invalid unicode character ${h}`, pos)
        return String.fromCodePoint(cp)
      })
      .join('')
  })
}
