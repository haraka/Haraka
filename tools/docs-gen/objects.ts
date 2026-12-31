import path from 'node:path'
import { sourceText } from './config.ts'
import { hookMaps, interfaceOf, interfaces, type Member, typeArgs } from './hooks.ts'
import { code, GENERATED, jsdoc, slug, table } from './markdown.ts'

const ROOT = path.resolve(import.meta.dirname, '../..')
const CORE = 'packages/kernel/haraka/src/core/'
const SMTP = 'packages/protocols/smtp/src/protocol.ts'

type Item = readonly [file: string, name: string]

/** The objects a handler reaches through its context, in reading order. The contexts themselves come from the hook maps. */
export const GROUPS: readonly { readonly title: string; readonly items: readonly Item[] }[] = [
  {
    title: 'Session objects',
    items: [
      [`${CORE}context.ts`, 'Session'],
      [`${CORE}context.ts`, 'RemoteInfo'],
      [`${CORE}context.ts`, 'LocalInfo'],
      [`${CORE}context.ts`, 'ProxyInfo'],
      [SMTP, 'TlsInfo'],
      [`${CORE}context.ts`, 'AuthIdentity'],
      [`${CORE}context.ts`, 'CredentialProbe'],
      [`${CORE}context.ts`, 'ListenerInfo'],
    ],
  },
  {
    title: 'Transaction objects',
    items: [
      [`${CORE}context.ts`, 'Transaction'],
      [`${CORE}envelope.ts`, 'Address'],
      [`${CORE}envelope.ts`, 'Recipient'],
      [`${CORE}envelope.ts`, 'RecipientStatus'],
      [SMTP, 'RecipientDsn'],
      [`${CORE}envelope.ts`, 'EnvelopeEditor'],
      [SMTP, 'EsmtpParams'],
    ],
  },
  {
    title: 'Headers and body',
    items: [
      [`${CORE}message.ts`, 'HeaderView'],
      [`${CORE}message.ts`, 'HeaderEditor'],
      [`${CORE}message.ts`, 'HeaderField'],
      [`${CORE}message.ts`, 'MessageBody'],
      [`${CORE}message.ts`, 'BodyStreamOptions'],
    ],
  },
  {
    title: 'Results and notes',
    items: [
      [`${CORE}state.ts`, 'PluginResults'],
      [`${CORE}state.ts`, 'ResultStore'],
      [`${CORE}state.ts`, 'ResultInput'],
      [`${CORE}state.ts`, 'ResultSearch'],
      [`${CORE}state.ts`, 'ResultEntry'],
      [`${CORE}state.ts`, 'Notes'],
      [`${CORE}state.ts`, 'NoteKey'],
      [`${CORE}state.ts`, 'NoteScope'],
      [`${CORE}state.ts`, 'defineNote'],
    ],
  },
  {
    title: 'Logging',
    items: [
      [`${CORE}log.ts`, 'Logger'],
      [`${CORE}log.ts`, 'LogMethod'],
    ],
  },
  {
    title: 'Services and DNS',
    items: [
      [`${CORE}services.ts`, 'Services'],
      [`${CORE}services.ts`, 'ServiceRef'],
      [`${CORE}services.ts`, 'DnsResolver'],
      [`${CORE}services.ts`, 'DnsAnswer'],
    ],
  },
  {
    title: 'Change log',
    items: [
      [`${CORE}changes.ts`, 'ChangeLog'],
      [`${CORE}changes.ts`, 'ChangeLogEntry'],
    ],
  },
  {
    title: 'Decisions',
    items: [
      [`${CORE}decision.ts`, 'Decision'],
      [`${CORE}decision.ts`, 'accept'],
      [`${CORE}decision.ts`, 'reject'],
      [`${CORE}decision.ts`, 'tempfail'],
      [`${CORE}decision.ts`, 'disconnect'],
      [`${CORE}decision.ts`, 'discard'],
      [`${CORE}decision.ts`, 'quarantine'],
      [`${CORE}decision.ts`, 'cont'],
      [`${CORE}decision.ts`, 'ReplyDecision'],
      [`${CORE}decision.ts`, 'RecordedDecision'],
      [`${CORE}decision.ts`, 'DecidedBy'],
    ],
  },
  { title: 'Setup', items: [[`${CORE}plugin.ts`, 'SetupEnv']] },
  {
    title: 'Objects of other hooks',
    items: [
      [`${CORE}context.ts`, 'ServerInfo'],
      ['packages/kernel/haraka/src/queue/outbound.ts', 'DeliveryAttempt'],
      ['packages/kernel/suite/src/deliver/index.ts', 'LocalDelivery'],
      ['packages/kernel/suite/src/imap/session.ts', 'ImapSessionState'],
      ['packages/kernel/suite/src/groupware/itip.ts', 'ImipEvent'],
      ['packages/kernel/suite/src/store/account-store.ts', 'AccountEvent'],
    ],
  },
  {
    title: 'Supporting types',
    items: [
      [`${CORE}ids.ts`, 'Brand'],
      [`${CORE}ids.ts`, 'SessionId'],
      [`${CORE}ids.ts`, 'TransactionId'],
      [`${CORE}ids.ts`, 'QueueId'],
      [`${CORE}ids.ts`, 'TraceId'],
      [`${CORE}ids.ts`, 'CommandId'],
      [`${CORE}ids.ts`, 'TenantId'],
      [`${CORE}ids.ts`, 'DomainName'],
      [`${CORE}ids.ts`, 'PrincipalId'],
      [`${CORE}ids.ts`, 'AccountId'],
      [`${CORE}ids.ts`, 'PluginName'],
      [`${CORE}ids.ts`, 'ListenerName'],
      [`${CORE}util.ts`, 'MaybePromise'],
      [`${CORE}util.ts`, 'JsonValue'],
      [`${CORE}util.ts`, 'JsonPrimitive'],
      [`${CORE}signal.ts`, 'Cancellable'],
      [SMTP, 'EnhancedStatus'],
      [SMTP, 'Reply'],
      [`${CORE}decision.ts`, 'ReplyText'],
      [`${CORE}decision.ts`, 'DsnFields'],
      [`${CORE}decision.ts`, 'DecidedReason'],
      [`${CORE}decision.ts`, 'FindingRef'],
      [`${CORE}log.ts`, 'LogLevel'],
      [`${CORE}log.ts`, 'ProcessScope'],
      [`${CORE}log.ts`, 'LogContext'],
      [`${CORE}log.ts`, 'LogFields'],
      [`${CORE}scope.ts`, 'ScopeKind'],
      [`${CORE}scope.ts`, 'ScopeRef'],
      [`${CORE}scope.ts`, 'PluginBinding'],
      [`${CORE}scope.ts`, 'ResolvedScope'],
      [`${CORE}error-policy.ts`, 'OnError'],
      [`${CORE}hooks.ts`, 'HookKind'],
      [`${CORE}services.ts`, 'DnsRecordType'],
      [`${CORE}services.ts`, 'DnsRecordMap'],
      [`${CORE}services.ts`, 'MxRecord'],
      [`${CORE}services.ts`, 'TlsaRecord'],
      [`${CORE}services.ts`, 'ExtensionPoint'],
      [`${CORE}context.ts`, 'Protocol'],
    ],
  },
]

export type Declaration =
  | { readonly kind: 'interface'; readonly doc: string; readonly members: Member[]; readonly heritage: string[] }
  | { readonly kind: 'type' | 'function'; readonly doc: string; readonly source: string }

/** Index of the first top-level character `stop` accepts; brackets nest, and the `=>` of a function type does not close one. */
function scan(text: string, from: number, stop: (i: number) => boolean): number {
  let depth = 0
  for (let i = from; i < text.length; i++) {
    if (depth === 0 && stop(i)) return i
    if (text.startsWith('=>', i)) i++
    else if ('<([{'.includes(text[i] as string)) depth++
    else if ('>)]}'.includes(text[i] as string)) depth--
  }
  return text.length
}

/** The JSDoc comment directly above `index`, or an empty string. */
function docAbove(text: string, index: number): string {
  const before = text.slice(0, index).trimEnd()
  if (!before.endsWith('*/')) return ''
  const start = before.lastIndexOf('/**')
  return start < 0 ? '' : jsdoc(before.slice(start + 3, -2))
}

/** `export interface|type|const <name>` in `text`, with its JSDoc; an interface's members, a type's or function's source. */
export function declaration(text: string, name: string): Declaration {
  const head = new RegExp(`^export (interface|type|const) ${name}\\b`, 'm').exec(text)
  if (head === null) throw new Error(`no exported interface, type or const ${name}`)
  const doc = docAbove(text, head.index)
  if (head[1] === 'interface') return { kind: 'interface', doc, ...interfaceOf(text, name) }
  const after = head.index + head[0].length
  if (head[1] === 'type') {
    const eq = scan(text, after, (i) => text[i] === '=' && text[i + 1] !== '>')
    const end = scan(text, eq + 1, (i) => {
      if (text[i] !== '\n') return false
      const next = text.slice(i).trimStart()
      return !/^[|&]|^\/\*/.test(next) && !/[|&=]$/.test(text.slice(eq, i).trimEnd())
    })
    return {
      kind: 'type',
      doc,
      source: `type ${name} = ${squash(text.slice(eq + 1, end).replace(/\/\*[\s\S]*?\*\//g, ''))}`,
    }
  }
  const eq = scan(text, after, (i) => text[i] === '=')
  const arrow = scan(text, eq + 1, (i) => text.startsWith('=>', i))
  return { kind: 'function', doc, source: `${name}${squash(text.slice(eq + 1, arrow))}` }
}

const squash = (text: string): string => text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/,? \)/g, ')').trim()

const V3_TAG = /\s*@v3\s+(\S+)/g

/** A JSDoc's text without its `@v3 <spelling>` tags, and the spellings. */
export function splitDoc(doc: string): { text: string; v3: string[] } {
  return { text: doc.replace(V3_TAG, '').trim(), v3: [...doc.matchAll(V3_TAG)].map((m) => m[1] as string) }
}

/** The text up to the first sentence end; a period inside `e.g.` or before a lower-case word does not end one. */
export function firstSentence(text: string): string {
  for (const m of text.matchAll(/[.!?](?=\s|$)/g)) {
    const at = m.index as number
    if (/\b(?:e\.g|i\.e|vs|etc)$/.test(text.slice(0, at))) continue
    if (/^[a-z]/.test(text.slice(at + 1).trimStart())) continue
    return text.slice(0, at + 1)
  }
  return text
}

const MDN = 'https://developer.mozilla.org/en-US/docs/Web'
const TS_UTILITY = 'https://www.typescriptlang.org/docs/handbook/utility-types.html'

/** Platform and TypeScript types the documented objects mention, and where each is documented. */
const STANDARD: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    ['Array', 'ArrayBuffer', 'Date', 'Error', 'Map', 'Promise', 'RegExp', 'Set', 'Uint8Array'].map((n) => [
      n,
      `${MDN}/JavaScript/Reference/Global_Objects/${n}`,
    ]),
  ),
  ReadonlyMap: `${MDN}/JavaScript/Reference/Global_Objects/Map`,
  ReadonlySet: `${MDN}/JavaScript/Reference/Global_Objects/Set`,
  ...Object.fromEntries(
    ['AbortController', 'AbortSignal', 'ReadableStream', 'Request', 'Response', 'URL'].map((n) => [
      n,
      `${MDN}/API/${n}`,
    ]),
  ),
  DOMException: `${MDN}/API/DOMException`,
  Partial: `${TS_UTILITY}#partialtype`,
  Readonly: `${TS_UTILITY}#readonlytype`,
  Record: `${TS_UTILITY}#recordkeys-type`,
  Omit: `${TS_UTILITY}#omittype-keys`,
}

/** The link target of a type name: the section of a documented object, else the page of a standard type. */
export type Linker = (name: string) => { readonly url: string; readonly standard: boolean } | undefined

/** The id of a documented object's heading: its name in lower case. */
export const idOf = (name: string): string => name.toLowerCase()

/** `documented` maps each documented name to the name whose heading explains it: a function documents its result type. */
export function linker(documented: ReadonlyMap<string, string>): Linker {
  return (name) => {
    const section = documented.get(name)
    if (section !== undefined) return { url: `#${idOf(section)}`, standard: false }
    const url = STANDARD[name]
    return url === undefined ? undefined : { url, standard: true }
  }
}

const NAME = /\b[A-Z][A-Za-z0-9]*\b/g

/** A type as written, as inline code; each name with a target is a link, longer names whole (`SessionContext` is not `Session`). */
export function typeCell(type: string, link: Linker): string {
  const out: string[] = []
  const flush = (plain: string) => {
    const body = plain.trim()
    if (body === '') out.push(plain)
    else out.push(`${/^\s*/.exec(plain)?.[0] ?? ''}${code(body)}${/\s*$/.exec(plain)?.[0] ?? ''}`)
  }
  let last = 0
  for (const m of type.matchAll(NAME)) {
    const target = link(m[0])
    const at = m.index as number
    if (target === undefined || (type[at - 1] === "'" && type[at + m[0].length] === "'")) continue
    flush(type.slice(last, m.index))
    out.push(`[${code(m[0])}](${target.url})`)
    last = (m.index as number) + m[0].length
  }
  flush(type.slice(last))
  return out.join('')
}

/**
 * Prose with backticks: a code span that is a documented name (`reject`, `reject()`) or holds type names becomes a link;
 * a capitalised name outside code links too, except a standard type that opens a sentence (`Set when ...`).
 */
export function linkProse(text: string, link: Linker): string {
  return text
    .split(/(`[^`]+`)/)
    .map((part, i) => {
      if (i % 2 === 1) {
        const inner = part.slice(1, -1)
        const exact = /^(\w+)(?:\(\))?$/.exec(inner)?.[1]
        const target = exact === undefined ? undefined : link(exact)
        return target && !target.standard ? `[${part}](${target.url})` : typeCell(inner, link)
      }
      return part.replace(NAME, (name, offset: number, whole: string) => {
        const target = link(name)
        if (target === undefined) return name
        const opens = /(?:^|[.;:]\s+)$/.test(whole.slice(0, offset))
        return target.standard && opens ? name : `[${name}](${target.url})`
      })
    })
    .join('')
}

const v3Cell = (tags: readonly string[]): string => tags.map(code).join(', ')

function parentOf(heritage: string): { name: string; omitted: Set<string> } {
  if (!heritage.startsWith('Omit<')) return { name: heritage.replace(/<.*$/, ''), omitted: new Set() }
  const [from = '', keys = ''] = typeArgs(heritage).args
  return { name: from.replace(/<.*$/, ''), omitted: new Set([...keys.matchAll(/'(\w+)'/g)].map((m) => m[1] as string)) }
}

/** The context interfaces the hook maps use, in order of first use, with the `ctx` type and the target they wrap. */
export function contexts(where = interfaces()): { name: string; file: string; ctx: string; target: string }[] {
  const names = new Set<string>()
  for (const { hooks } of hookMaps('SuiteHooks')) for (const h of hooks) names.add(h.context.replace(/<.*$/, ''))
  return [...names].map((name) => {
    const file = where.get(name)
    if (file === undefined) throw new Error(`no source file declares context ${name}`)
    const [kind = ''] = interfaceOf(sourceText(file), name).heritage
    const { name: wrapper, args } = typeArgs(kind)
    const [ctx = '', target = ''] = args
    if (wrapper !== 'ContextKind') throw new Error(`${name} does not extend ContextKind`)
    return { name, file, ctx: ctx.replace(/<.*$/, ''), target }
  })
}

const memberRows = (members: readonly Member[], link: Linker, prefix: string) => {
  const rows = members.map((m) => {
    const { text, v3 } = splitDoc(m.doc)
    const name = `${prefix}${m.name}${m.optional ? '?' : ''}${m.method ? '()' : ''}`
    return [code(name), typeCell(m.type, link), v3Cell(v3), linkProse(firstSentence(text), link)] as const
  })
  const withV3 = rows.some((r) => r[2] !== '')
  const head = withV3 ? ['Member', 'Type', 'v3', 'Description'] : ['Member', 'Type', 'Description']
  return table(
    head,
    rows.map((r) => (withV3 ? [...r] : [r[0], r[1], r[3]])),
  )
}

/** The heading line of a documented object; the id is explicit so other pages can link to it. */
const heading = (name: string): string => `### ${name} {#${idOf(name)}}`

interface BlockOptions {
  readonly prefix?: string
  readonly intro?: string
  /** The documented name a parent type goes by: a context's `ctx` type is documented as the context. */
  readonly section?: (parent: string) => string
}

function declarationBlock(name: string, d: Declaration, link: Linker, opts: BlockOptions = {}): string {
  const { text, v3 } = splitDoc(d.doc)
  const parts = [heading(name), linkProse(text, link)]
  if (v3.length) parts.push(`v3: ${v3Cell(v3)}`)
  if (opts.intro) parts.push(opts.intro)
  if (d.kind === 'interface') {
    for (const { name: parent, omitted } of d.heritage.map(parentOf)) {
      const except = [...omitted].map((o) => code(`${opts.prefix ?? ''}${o}`)).join(' and ')
      parts.push(
        `Includes the members of ${typeCell(opts.section?.(parent) ?? parent, link)}${except ? `, except ${except}` : ''}.`,
      )
    }
    if (d.members.length) parts.push(memberRows(d.members, link, opts.prefix ?? ''))
  } else {
    parts.push(
      d.kind === 'type'
        ? `Type: ${typeCell(d.source.replace(/^type \w+ = (?:\| )?/, ''), link)}`
        : typeCell(d.source, link),
    )
  }
  return parts.filter(Boolean).join('\n\n')
}

export async function objectsPage(): Promise<string> {
  const where = interfaces()
  const ctxs = contexts(where)
  const baseFile = where.get('BaseCtx')
  if (baseFile === undefined) throw new Error('no source file declares BaseCtx')
  const names = ['BaseCtx', ...ctxs.map((c) => c.name), ...GROUPS.flatMap((g) => g.items.map(([, name]) => name))]
  const documented = new Map(names.map((n) => [n, n]))
  for (const [file, name] of GROUPS.flatMap((g) => g.items)) {
    const d = declaration(sourceText(path.join(ROOT, file)), name)
    const result = d.kind === 'function' ? /\): ([A-Z]\w*)$/.exec(d.source)?.[1] : undefined
    if (result !== undefined && !documented.has(result)) documented.set(result, name)
  }
  const link = linker(documented)
  const ids = new Set<string>()
  const claim = (id: string) => {
    if (ids.has(id)) throw new Error(`two headings make the anchor #${id}`)
    ids.add(id)
  }
  const ctxSection = (parent: string) => ctxs.find((c) => c.ctx === parent)?.name ?? parent

  const parts = [
    '# Plugin objects',
    GENERATED('the TypeScript interfaces and their JSDoc'),
    [
      'The objects a native plugin handler touches, as the root `haraka` package exports their types.',
      'A handler is `(ctx, ...arguments)`; the [hooks reference](hooks.md) names the context each hook gets and the [plugin guide](../../guide/plugins/writing.md) shows handlers at work.',
      'The v3 column gives the spelling a v3 plugin used for the same thing; where the behaviour differs, the description says how.',
      'Standard types link to their reference pages.',
    ].join(' '),
    '## Hook contexts',
  ]
  claim('hook-contexts')
  claim(idOf('BaseCtx'))
  parts.push(declarationBlock('BaseCtx', declaration(sourceText(baseFile), 'BaseCtx'), link, { prefix: 'ctx.' }))
  for (const c of ctxs) {
    claim(idOf(c.name))
    const ctxFile = where.get(c.ctx)
    if (ctxFile === undefined) throw new Error(`no source file declares ${c.ctx}`)
    const own = declaration(sourceText(ctxFile), c.ctx)
    if (own.kind !== 'interface') throw new Error(`${c.ctx} is not an interface`)
    const doc = [declaration(sourceText(c.file), c.name).doc, own.doc].filter(Boolean).join(' ')
    parts.push(
      declarationBlock(c.name, { ...own, doc }, link, {
        prefix: 'ctx.',
        intro: `Built from ${typeCell(c.target.replace(/<.*$/, ''), link)}.`,
        section: ctxSection,
      }),
    )
  }
  for (const g of GROUPS) {
    parts.push(`## ${g.title}`)
    claim(slug(g.title))
    for (const [file, name] of g.items) {
      claim(idOf(name))
      const abs = path.join(ROOT, file)
      parts.push(declarationBlock(name, declaration(sourceText(abs), name), link))
    }
  }
  const page = `${parts.join('\n\n')}\n`
  for (const m of page.matchAll(/\]\(#([^)]+)\)/g)) {
    if (!ids.has(m[1] as string)) throw new Error(`a link points at #${m[1]}, which no heading has`)
  }
  return page
}
