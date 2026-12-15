import type { JCalValue, JCard, JCardProperty, VCardDocument, VCardVersion } from '../content-line.ts'
import type { Card } from '../jscontact.ts'
import { ownValue, pointer } from './patch.ts'
import { basicDateTime } from './vcard.ts'

type Obj = Record<string, unknown>
type Params = Record<string, string | readonly string[]>

const CONTEXT_TYPES: Readonly<Record<string, string>> = {
  private: 'home',
  work: 'work',
  billing: 'billing',
  delivery: 'delivery',
}
const FEATURE_TYPES: Readonly<Record<string, string>> = {
  mobile: 'cell',
  fax: 'fax',
  'main-number': 'main-number',
  pager: 'pager',
  text: 'text',
  textphone: 'textphone',
  video: 'video',
  voice: 'voice',
}
const LEVELS: Readonly<Record<string, string>> = { low: 'beginner', medium: 'average', high: 'expert' }
const N_KINDS = ['surname', 'given', 'given2', 'title', 'credential', 'surname2', 'generation']
const ADR_NEW = [
  'room',
  'apartment',
  'floor',
  'number',
  'name',
  'building',
  'block',
  'subdistrict',
  'district',
  'landmark',
  'direction',
]
const PREFIX: Readonly<Record<string, string>> = {
  nicknames: 'nick',
  organizations: 'org',
  titles: 'title',
  emails: 'email',
  onlineServices: 'os',
  phones: 'phone',
  preferredLanguages: 'lang',
  calendars: 'cal',
  schedulingAddresses: 'sched',
  addresses: 'addr',
  cryptoKeys: 'key',
  directories: 'dir',
  links: 'link',
  media: 'media',
  anniversaries: 'anniv',
  notes: 'note',
  personalInfo: 'info',
  pronouns: 'pronoun',
}

/** Card properties this module converts; anything else at the top level becomes JSPROP (RFC 9555 §3.1.1). */
const KNOWN = new Set([
  '@type',
  'version',
  'created',
  'kind',
  'language',
  'members',
  'prodId',
  'relatedTo',
  'uid',
  'updated',
  'name',
  'speakToAs',
  'keywords',
  'localizations',
  'vCardProps',
  ...Object.keys(PREFIX),
])

const keysOf = (o: unknown): string[] => (o && typeof o === 'object' ? Object.keys(o) : [])
const list = (v: string | readonly string[] | undefined): string[] =>
  v === undefined ? [] : Array.isArray(v) ? [...v] : [v as string]
const one = (v: readonly string[]): string | readonly string[] => (v.length === 1 ? (v[0] as string) : v)

/** Escapes `\`, `,` and `;` for a JSCOMPS entry (RFC 9555 §3.3.1). */
const compEscape = (s: string) => s.replace(/[\\,;]/g, (c) => `\\${c}`)

class Out {
  readonly props: JCardProperty[] = []
  groups = 0
  readonly usedGroups = new Set<string>()

  /** An Apple-style group name (`itemN`) no property of the card uses. */
  newGroup(): string {
    let group: string
    do group = `item${++this.groups}`
    while (this.usedGroups.has(group))
    this.usedGroups.add(group)
    return group
  }

  push(name: string, params: Params, type: string, ...values: JCalValue[]): void {
    this.props.push([name, params, type, ...values])
  }

  /** The common parameters of a converted object: id, vCardParams, pref, contexts/features as TYPE, label. */
  emit(
    collection: string,
    n: number,
    id: string,
    obj: Obj,
    name: string,
    params: Params,
    type: string,
    value: JCalValue,
  ): void {
    const p: Params = id === `${PREFIX[collection]}${n}` ? { ...params } : { 'prop-id': id, ...params }
    const types = [
      ...keysOf(obj.contexts).map((c) => ownValue(CONTEXT_TYPES, c) ?? c),
      ...keysOf(obj.features).map((f) => ownValue(FEATURE_TYPES, f) ?? f),
    ]
    const extra = (obj.vCardParams ?? {}) as Params
    const allTypes = [...types, ...list(extra.type)]
    if (allTypes.length > 0) p.type = one(allTypes)
    if (typeof obj.pref === 'number') p.pref = String(obj.pref)
    for (const [k, v] of Object.entries(extra)) if (k !== 'type') p[k] = v
    if (typeof obj.label === 'string') {
      if (typeof p.group !== 'string') p.group = this.newGroup()
      this.push(name, p, type, value)
      this.push('x-ablabel', { group: p.group }, 'text', obj.label)
      return
    }
    this.push(name, p, type, value)
  }
}

function nValue(name: Obj): { value: JCalValue[]; params: Params } {
  const comps = (name.components ?? []) as Obj[]
  // Family and suffix take their RFC 9554 counterparts too, in component order (RFC 9555 Table 1).
  const by = (...k: string[]) => comps.filter((c) => k.includes(String(c.kind))).map((c) => String(c.value))
  const parts: string[][] = [
    by('surname', 'surname2'),
    by('given'),
    by('given2'),
    by('title'),
    by('credential', 'generation'),
    by('surname2'),
    by('generation'),
  ]
  const extended = parts[5]?.length || parts[6]?.length
  const used = extended ? parts : parts.slice(0, 5)
  const value = used.map((v) => (v.length === 1 ? (v[0] as string) : v.length === 0 ? '' : v))
  const params: Params = {}
  if (name.isOrdered === true)
    params.jscomps = jscompsOf(comps, N_KINDS, parts, (name.defaultSeparator as string | undefined) ?? null)
  const sortAs = name.sortAs as Record<string, string> | undefined
  if (sortAs) {
    const s = N_KINDS.slice(0, extended ? 7 : 5).map((k) => sortAs[k] ?? '')
    while (s.at(-1) === '') s.pop()
    params['sort-as'] = one(s)
  }
  return { value, params }
}

/**
 * The JSCOMPS value (RFC 9555 §3.3.1) of ordered components: `kinds[i]` names structured component `i`, `parts[i]`
 * holds its values; each component points at the first unused position of its value.
 */
function jscompsOf(
  comps: readonly Obj[],
  kinds: readonly string[],
  parts: readonly string[][],
  sep: string | null,
): string {
  const used = new Set<string>()
  const entries = [sep === null ? '' : `s,${compEscape(sep)}`]
  for (const c of comps) {
    const kind = String(c.kind)
    if (kind === 'separator') {
      entries.push(`s,${compEscape(String(c.value))}`)
      continue
    }
    const i = kinds.lastIndexOf(kind)
    // A kind without a slot in the structured value (RFC 9555 Tables 1 and 2) cannot be pointed at.
    if (i < 0) continue
    const values = parts[i] as string[]
    let n = values.indexOf(String(c.value))
    while (used.has(`${i},${n}`)) n = values.indexOf(String(c.value), n + 1)
    used.add(`${i},${n}`)
    entries.push(n === 0 ? String(i) : `${i},${n}`)
  }
  return entries.join(';')
}

const ADR_KINDS = ['postOfficeBox', 'apartment', 'name', 'locality', 'region', 'postcode', 'country', ...ADR_NEW]

/**
 * ADR from components (RFC 9555 Table 2): the RFC 9554 form when a component has no RFC 6350 slot; its extended and
 * street slots then repeat the new components for older readers.
 */
function adrValue(adr: Obj): { value: JCalValue[]; params: Params } {
  const comps = ((adr.components ?? []) as Obj[]).filter((c) => c.kind !== 'separator')
  const by = (...kinds: string[]) => kinds.flatMap((k) => comps.filter((c) => c.kind === k).map((c) => String(c.value)))
  const join = (vs: string[]): JCalValue => (vs.length === 1 ? (vs[0] as string) : vs.length === 0 ? '' : vs)
  const extended = comps.some((c) => ADR_NEW.includes(String(c.kind)) && c.kind !== 'apartment' && c.kind !== 'name')
  const spaced = (vs: string[]) => (vs.length === 0 ? '' : vs.join(' '))
  const base: JCalValue[] = [
    join(by('postOfficeBox')),
    extended ? spaced(by('room', 'floor', 'apartment', 'building')) : join(by('apartment')),
    extended
      ? spaced(by('number', 'name', 'block', 'direction', 'landmark', 'subdistrict', 'district'))
      : join(by('name')),
    join(by('locality')),
    join(by('region')),
    join(by('postcode')),
    join(by('country')),
  ]
  const value = extended ? [...base, ...ADR_NEW.map((k) => join(by(k)))] : base
  const params: Params = {}
  if (typeof adr.full === 'string') params.label = adr.full
  if (typeof adr.coordinates === 'string') params.geo = adr.coordinates
  if (typeof adr.timeZone === 'string') params.tz = adr.timeZone
  if (typeof adr.countryCode === 'string') params.cc = adr.countryCode
  if (adr.isOrdered === true) {
    const kinds = extended ? ['postOfficeBox', '', '', ...ADR_KINDS.slice(3)] : ADR_KINDS.slice(0, 7)
    const parts = kinds.map((k) => (k === '' ? [] : by(k)))
    params.jscomps = jscompsOf(
      (adr.components ?? []) as Obj[],
      kinds,
      parts,
      (adr.defaultSeparator as string | undefined) ?? null,
    )
  }
  return { value, params }
}

function anniversaryValue(date: Obj): { type: string; value: string; params: Params } | null {
  if (date['@type'] === 'Timestamp' && typeof date.utc === 'string')
    return { type: 'timestamp', value: date.utc, params: {} }
  const pad = (n: unknown) => String(n).padStart(2, '0')
  const { year, month, day } = date as { year?: number; month?: number; day?: number }
  let value: string
  if (year !== undefined)
    value = `${String(year).padStart(4, '0')}${month !== undefined ? `-${pad(month)}${day !== undefined ? `-${pad(day)}` : ''}` : ''}`
  else if (month !== undefined && day !== undefined) value = `--${pad(month)}-${pad(day)}`
  else return null
  return {
    type: 'date-and-or-time',
    value,
    params: typeof date.calendarScale === 'string' ? { calscale: date.calendarScale } : {},
  }
}

const NAME_ORDER = ['title', 'given', 'given2', 'surname', 'surname2', 'generation', 'credential']

/** RFC 9555 §3.1: FN from the name components; ordered ones as written, with their separators. */
function derivedFullName(name: Obj | undefined): string {
  const comps = (name?.components ?? []) as Obj[]
  if (name?.isOrdered !== true) {
    const sorted = [...comps]
      .filter((c) => c.kind !== 'separator')
      .sort((a, b) => NAME_ORDER.indexOf(String(a.kind)) - NAME_ORDER.indexOf(String(b.kind)))
    return sorted.map((c) => String(c.value)).join(' ')
  }
  const sep = typeof name.defaultSeparator === 'string' ? name.defaultSeparator : ' '
  let out = ''
  comps.forEach((c, i) => {
    if (c.kind === 'separator') out += String(c.value)
    else out += `${i > 0 && comps[i - 1]?.kind !== 'separator' ? sep : ''}${String(c.value)}`
  })
  return out
}

/** Shadow copies kept in vCardProps (FN/UID with parameters): reused while their value still matches the card. */
function takeShadow(props: JCardProperty[], name: string, value: string | undefined): JCardProperty | undefined {
  const i = props.findIndex((p) => p[0] === name && p[3] === value)
  if (i < 0) return undefined
  return props.splice(i, 1)[0]
}

/** JSContact → vCard 4.0-typed jCard (RFC 9555 §3); `version` is the version `serialize` writes by default. */
export function fromJSContact(card: Card, version: VCardVersion): VCardDocument {
  const c = card as unknown as Obj
  const out = new Out()
  const rest = [...((c.vCardProps ?? []) as JCardProperty[])].filter((p) => p[0] !== 'version')
  const name = c.name as Obj | undefined
  for (const p of rest) if (typeof p[1].group === 'string') out.usedGroups.add(p[1].group)
  for (const collection of Object.keys(PREFIX))
    for (const obj of Object.values((c[collection] ?? {}) as Record<string, Obj>)) {
      const group = (obj.vCardParams as Params | undefined)?.group
      if (typeof group === 'string') out.usedGroups.add(group)
    }
  const each = (collection: string, f: (id: string, obj: Obj, n: number) => void) => {
    let n = 0
    const target =
      collection === 'pronouns'
        ? ((c.speakToAs as Obj | undefined)?.pronouns as Obj | undefined)
        : (c[collection] as Obj | undefined)
    for (const [id, obj] of Object.entries(target ?? {})) f(id, obj as Obj, ++n)
  }
  const plain = (
    collection: string,
    vname: string,
    key: string,
    type = 'text',
    more: (o: Obj, p: Params) => void = () => {},
  ) =>
    each(collection, (id, o, n) => {
      const p: Params = {}
      more(o, p)
      out.emit(collection, n, id, o, vname, p, type, String(o[key]))
    })

  if (c.kind !== undefined) out.push('kind', {}, 'text', String(c.kind))
  if (c.uid !== undefined) {
    const shadow = takeShadow(rest, 'uid', String(c.uid))
    out.props.push(shadow ?? ['uid', {}, 'uri', String(c.uid)])
  }
  const full = name?.full as string | undefined
  const fnShadow = takeShadow(rest, 'fn', full)
  if (fnShadow) out.props.push(fnShadow)
  else if (full !== undefined) out.push('fn', {}, 'text', full)
  else if (!rest.some((p) => p[0] === 'fn')) {
    const derived = derivedFullName(name)
    out.push('fn', derived ? { derived: 'TRUE' } : {}, 'text', derived)
  }
  if (name?.components !== undefined || name?.sortAs !== undefined) {
    const n = nValue(name)
    out.push('n', { ...n.params, ...((name.vCardParams ?? {}) as Params) }, 'text', n.value)
  }
  plain('nicknames', 'nickname', 'name')
  each('organizations', (id, o, n) => {
    const units = ((o.units ?? []) as Obj[]).map((u) => String(u.name))
    const value: JCalValue = units.length > 0 ? [String(o.name ?? ''), ...units] : String(o.name ?? '')
    const p: Params = {}
    const sorts = [String(o.sortAs ?? ''), ...((o.units ?? []) as Obj[]).map((u) => String(u.sortAs ?? ''))]
    while (sorts.at(-1) === '') sorts.pop()
    if (sorts.length > 0) p['sort-as'] = one(sorts)
    out.emit('organizations', n, id, o, 'org', p, 'text', value)
  })
  each('titles', (id, o, n) =>
    out.emit('titles', n, id, o, o.kind === 'role' ? 'role' : 'title', {}, 'text', String(o.name)),
  )
  each('emails', (id, o, n) => out.emit('emails', n, id, o, 'email', {}, 'text', String(o.address)))
  each('phones', (id, o, n) => {
    const number = String(o.number)
    out.emit('phones', n, id, o, 'tel', {}, number.startsWith('tel:') ? 'uri' : 'text', number)
  })
  each('onlineServices', (id, o, n) => {
    const p: Params = {}
    const vname = o.vCardName === 'impp' ? 'impp' : 'socialprofile'
    if (typeof o.service === 'string') p['service-type'] = o.service
    const value = typeof o.uri === 'string' ? o.uri : String(o.user ?? '')
    if (typeof o.uri === 'string' && typeof o.user === 'string') p.username = o.user
    out.emit('onlineServices', n, id, o, vname, p, typeof o.uri === 'string' ? 'uri' : 'text', value)
  })
  plain('preferredLanguages', 'lang', 'language', 'language-tag')
  if (c.language !== undefined) out.push('language', {}, 'language-tag', String(c.language))
  each('addresses', (id, o, n) => {
    const a = adrValue(o)
    out.emit('addresses', n, id, o, 'adr', a.params, 'text', a.value)
  })
  each('media', (id, o, n) => {
    const p: Params = typeof o.mediaType === 'string' ? { mediatype: o.mediaType } : {}
    out.emit('media', n, id, o, String(o.kind ?? 'photo'), p, 'uri', String(o.uri))
  })
  each('anniversaries', (id, o, n) => {
    const v = anniversaryValue((o.date ?? {}) as Obj)
    if (!v) return
    const kind = o.kind === 'birth' ? 'bday' : o.kind === 'death' ? 'deathdate' : 'anniversary'
    out.emit('anniversaries', n, id, o, kind, v.params, v.type, v.value)
    const place = o.place as Obj | undefined
    if (place?.full !== undefined)
      out.push(o.kind === 'birth' ? 'birthplace' : 'deathplace', {}, 'text', String(place.full))
    else if (place?.coordinates !== undefined)
      out.push(o.kind === 'birth' ? 'birthplace' : 'deathplace', {}, 'uri', String(place.coordinates))
  })
  const speak = c.speakToAs as Obj | undefined
  if (typeof speak?.grammaticalGender === 'string')
    out.push('gramgender', {}, 'text', speak.grammaticalGender.toUpperCase())
  plain('pronouns', 'pronouns', 'pronouns')
  each('links', (id, o, n) => {
    const p: Params = typeof o.mediaType === 'string' ? { mediatype: o.mediaType } : {}
    out.emit('links', n, id, o, o.kind === 'contact' ? 'contact-uri' : 'url', p, 'uri', String(o.uri))
  })
  each('cryptoKeys', (id, o, n) => {
    const p: Params = typeof o.mediaType === 'string' ? { mediatype: o.mediaType } : {}
    out.emit('cryptoKeys', n, id, o, 'key', p, 'uri', String(o.uri))
  })
  each('calendars', (id, o, n) => {
    const p: Params = typeof o.mediaType === 'string' ? { mediatype: o.mediaType } : {}
    out.emit('calendars', n, id, o, o.kind === 'freeBusy' ? 'fburl' : 'caluri', p, 'uri', String(o.uri))
  })
  plain('schedulingAddresses', 'caladruri', 'uri', 'uri')
  each('directories', (id, o, n) => {
    const p: Params = typeof o.mediaType === 'string' ? { mediatype: o.mediaType } : {}
    if (typeof o.listAs === 'number') p.index = String(o.listAs)
    out.emit('directories', n, id, o, o.kind === 'entry' ? 'source' : 'org-directory', p, 'uri', String(o.uri))
  })
  each('notes', (id, o, n) => {
    const p: Params = {}
    if (typeof o.created === 'string') p.created = basicDateTime(o.created)
    const author = o.author as Obj | undefined
    if (typeof author?.name === 'string') p['author-name'] = author.name
    if (typeof author?.uri === 'string') p.author = author.uri
    out.emit('notes', n, id, o, 'note', p, 'text', String(o.note))
  })
  each('personalInfo', (id, o, n) => {
    const p: Params = {}
    if (typeof o.level === 'string') p.level = o.kind === 'expertise' ? (ownValue(LEVELS, o.level) ?? o.level) : o.level
    if (typeof o.listAs === 'number') p.index = String(o.listAs)
    out.emit('personalInfo', n, id, o, String(o.kind), p, 'text', String(o.value))
  })
  for (const m of keysOf(c.members)) out.push('member', {}, 'uri', m)
  for (const [uri, rel] of Object.entries((c.relatedTo ?? {}) as Record<string, Obj>)) {
    const types = keysOf(rel.relation)
    out.push(
      'related',
      types.length > 0 ? { type: one(types) } : {},
      /^[a-z][a-z0-9+.-]*:/i.test(uri) ? 'uri' : 'text',
      uri,
    )
  }
  const keywords = keysOf(c.keywords)
  if (keywords.length > 0) out.push('categories', {}, 'text', ...keywords)
  if (c.prodId !== undefined) out.push('prodid', {}, 'text', String(c.prodId))
  if (c.created !== undefined) out.push('created', {}, 'timestamp', String(c.created))
  if (c.updated !== undefined) out.push('rev', {}, 'timestamp', String(c.updated))
  for (const [k, v] of Object.entries(c))
    if (!KNOWN.has(k)) out.push('jsprop', { jsptr: pointer(k) }, 'text', JSON.stringify(v))
  for (const collection of Object.keys(PREFIX))
    for (const [id, obj] of Object.entries((c[collection] ?? {}) as Record<string, Obj>))
      for (const [k, v] of Object.entries(obj))
        if (k.includes(':')) out.push('jsprop', { jsptr: pointer(collection, id, k) }, 'text', JSON.stringify(v))
  const jcard: JCard = ['vcard', [['version', {}, 'text', '4.0'], ...out.props, ...rest]]
  return { version, card: jcard }
}
