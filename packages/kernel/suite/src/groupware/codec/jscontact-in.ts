import type { JCalParameters, JCalValue, JCardProperty, VCardDocument } from '../content-line.ts'
import type { Card } from '../jscontact.ts'
import { ownValue, setIfAbsent, setOwn } from './patch.ts'
import { vcardDateTime } from './vcard.ts'

type Obj = Record<string, unknown>
type Params = Record<string, string | readonly string[]>

const CONTEXTS: Readonly<Record<string, string>> = { home: 'private', work: 'work' }
const ADR_CONTEXTS: Readonly<Record<string, string>> = { ...CONTEXTS, billing: 'billing', delivery: 'delivery' }
const TEL_FEATURES: Readonly<Record<string, string>> = {
  cell: 'mobile',
  fax: 'fax',
  'main-number': 'main-number',
  pager: 'pager',
  text: 'text',
  textphone: 'textphone',
  video: 'video',
  voice: 'voice',
}
const LEVELS: Readonly<Record<string, string>> = { beginner: 'low', average: 'medium', expert: 'high' }

/** RFC 9555 Table 1: N components left to right, then RFC 9554's secondary surname and generation. */
const N_KINDS = ['surname', 'given', 'given2', 'title', 'credential', 'surname2', 'generation'] as const
/** RFC 9555 Table 2 / RFC 9554 §5.1: the 18 ADR components. */
const ADR_KINDS = [
  'postOfficeBox',
  'apartment',
  'name',
  'locality',
  'region',
  'postcode',
  'country',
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
] as const

const asList = (v: string | readonly string[] | undefined): string[] =>
  v === undefined ? [] : Array.isArray(v) ? [...v] : [v as string]
const one = (v: readonly string[]): string | readonly string[] => (v.length === 1 ? (v[0] as string) : v)
const setOf = (vs: readonly string[]): Record<string, true> => Object.fromEntries(vs.map((v) => [v, true as const]))
const componentValues = (c: JCalValue | undefined): string[] =>
  c === undefined ? [] : Array.isArray(c) ? c.map(String).filter((v) => v !== '') : String(c) === '' ? [] : [String(c)]

/** Positional ids per collection; PROP-ID wins (RFC 9555 §2.3.18). */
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

class Builder {
  readonly card: Obj = { '@type': 'Card', version: '2.0' }
  readonly vCardProps: JCardProperty[] = []
  readonly counters = new Map<string, number>()
  readonly byGroup = new Map<string, Obj>()

  add(collection: string, obj: Obj, params: Params): string {
    const n = (this.counters.get(collection) ?? 0) + 1
    this.counters.set(collection, n)
    const id = typeof params['prop-id'] === 'string' ? params['prop-id'] : `${PREFIX[collection]}${n}`
    const target = collection === 'pronouns' ? this.speakToAs() : this.card
    target[collection] ??= {}
    const coll = target[collection] as Obj
    setOwn(coll, id, obj)
    const group = params.group
    if (typeof group === 'string') this.byGroup.set(group, obj)
    return id
  }

  speakToAs(): Obj {
    this.card.speakToAs ??= { '@type': 'SpeakToAs' }
    return this.card.speakToAs as Obj
  }
}

/** Sets `vCardParams` to the parameters no rule consumed (RFC 9555 §2.15.2). */
function leftover(obj: Obj, params: JCalParameters, used: readonly string[], types: readonly string[] = []): void {
  const rest: Params = {}
  for (const [k, v] of Object.entries(params)) if (!used.includes(k) && k !== 'prop-id' && k !== 'type') rest[k] = v
  if (types.length > 0) rest.type = one(types)
  if (Object.keys(rest).length > 0) obj.vCardParams = rest
}

/** TYPE values → `contexts` (and phone `features`); unknown values stay for `vCardParams`. */
function typeParams(
  obj: Obj,
  params: JCalParameters,
  contexts = CONTEXTS,
  features?: Readonly<Record<string, string>>,
): string[] {
  const unknown: string[] = []
  const ctx: string[] = []
  const feat: string[] = []
  for (const t of asList(params.type)) {
    const context = ownValue(contexts, t)
    const feature = features && ownValue(features, t)
    if (context) ctx.push(context)
    else if (feature) feat.push(feature)
    else unknown.push(t)
  }
  if (ctx.length > 0) obj.contexts = setOf(ctx)
  if (feat.length > 0) obj.features = setOf(feat)
  return unknown
}

function pref(obj: Obj, params: JCalParameters): void {
  const p = Number(params.pref)
  if (params.pref !== undefined && Number.isInteger(p) && p >= 1 && p <= 100) obj.pref = p
}

/** A jCard date-and-or-time → PartialDate or Timestamp (RFC 9555 §2.2.2); null when neither fits. */
function anniversaryDate(type: string, v: string, params: JCalParameters): Obj | null {
  if (type === 'timestamp' || (type === 'date-and-or-time' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v))) {
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v) ? { '@type': 'Timestamp', utc: v } : null
  }
  if (type !== 'date-and-or-time' && type !== 'date') return null
  const m = /^(?:(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?|--(\d{2})-(\d{2}))$/.exec(v)
  if (!m) return null
  const d: Obj = { '@type': 'PartialDate' }
  if (m[1]) d.year = Number(m[1])
  if (m[2] ?? m[4]) d.month = Number(m[2] ?? m[4])
  if (m[3] ?? m[5]) d.day = Number(m[3] ?? m[5])
  if (typeof params.calscale === 'string') d.calendarScale = params.calscale
  return d
}

/** JSCOMPS (RFC 9555 §3.3.1) → ordered components, or null when absent or invalid. */
function jscomps(
  param: string | undefined,
  structured: readonly JCalValue[],
  kinds: readonly string[],
): { components: Obj[]; separator: string | null } | null {
  if (param === undefined) return null
  const entries: string[] = []
  let cur = ''
  for (let i = 0; i < param.length; i++) {
    const c = param[i] as string
    if (c === '\\' && i + 1 < param.length) cur += param[++i]
    else if (c === ';') {
      entries.push(cur)
      cur = ''
    } else cur += c
  }
  entries.push(cur)
  const [sepEntry, ...rest] = entries
  const separator =
    sepEntry === '' || sepEntry === undefined ? null : sepEntry.startsWith('s,') ? sepEntry.slice(2) : undefined
  if (separator === undefined) return null
  const components: Obj[] = []
  for (const e of rest) {
    if (e.startsWith('s,')) {
      components.push({ kind: 'separator', value: e.slice(2) })
      continue
    }
    const m = /^(\d+)(?:,(\d+))?$/.exec(e)
    if (!m) return null
    const values = componentValues(structured[Number(m[1])])
    const value = values[Number(m[2] ?? 0)]
    const kind = kinds[Number(m[1])]
    if (value === undefined || kind === undefined) return null
    components.push({ kind, value })
  }
  return { components, separator }
}

function nameFrom(value: JCalValue, params: JCalParameters): Obj {
  const parts = Array.isArray(value) ? value : [value]
  const ordered = jscomps(typeof params.jscomps === 'string' ? params.jscomps : undefined, parts, N_KINDS)
  const name: Obj = { '@type': 'Name' }
  if (ordered) {
    name.components = ordered.components.map((c) => ({ '@type': 'NameComponent', ...c }))
    name.isOrdered = true
    if (ordered.separator !== null) name.defaultSeparator = ordered.separator
  } else {
    const surname2 = new Set(componentValues(parts[5]))
    const generation = new Set(componentValues(parts[6]))
    const comps: Obj[] = []
    N_KINDS.forEach((kind, i) => {
      for (const v of componentValues(parts[i])) {
        if ((kind === 'surname' && surname2.has(v)) || (kind === 'credential' && generation.has(v))) continue
        comps.push({ '@type': 'NameComponent', kind, value: v })
      }
    })
    if (comps.length > 0) name.components = comps
  }
  const sortAs = asList(params['sort-as'])
  if (sortAs.length > 0) {
    const s: Record<string, string> = {}
    sortAs.forEach((v, i) => {
      const kind = N_KINDS[i]
      if (v !== '' && kind) s[kind] = v
    })
    name.sortAs = s
  }
  return name
}

function addressFrom(value: JCalValue, params: JCalParameters): Obj {
  const parts = Array.isArray(value) ? value : [value]
  const adr: Obj = { '@type': 'Address' }
  const ordered = jscomps(typeof params.jscomps === 'string' ? params.jscomps : undefined, parts, ADR_KINDS)
  if (ordered) {
    adr.components = ordered.components.map((c) => ({ '@type': 'AddressComponent', ...c }))
    adr.isOrdered = true
    if (ordered.separator !== null) adr.defaultSeparator = ordered.separator
  } else {
    // RFC 9554 values carry the new components; then the extended and street components are only for old readers.
    const extended = parts.slice(7).some((p) => componentValues(p).length > 0)
    const comps: Obj[] = []
    parts.forEach((p, i) => {
      if (extended && (i === 1 || i === 2)) return
      const kind = ADR_KINDS[i]
      if (kind) for (const v of componentValues(p)) comps.push({ '@type': 'AddressComponent', kind, value: v })
    })
    if (comps.length > 0) adr.components = comps
  }
  if (typeof params.label === 'string') adr.full = params.label
  if (typeof params.geo === 'string') adr.coordinates = params.geo
  if (typeof params.tz === 'string') adr.timeZone = params.tz
  if (typeof params.cc === 'string') adr.countryCode = params.cc
  return adr
}

const resource = (kind: string | undefined, uri: string, params: JCalParameters): Obj => {
  const r: Obj = { uri }
  if (kind) r.kind = kind
  if (typeof params.mediatype === 'string') r.mediaType = params.mediatype
  pref(r, params)
  return r
}

/** vCard → JSContact Card version 2.0 (RFC 9555 §2 as updated by RFC 9982), lossless through vCardProps/vCardParams. */
export function toJSContact(doc: VCardDocument): Card {
  const b = new Builder()
  const props = doc.card[1].filter((p) => p[0] !== 'version')
  const fns = props.filter((p) => p[0] === 'fn' && p[1].language === undefined)
  const mainFn = fns.reduce<JCardProperty | undefined>(
    (best, p) => (!best || Object.keys(p[1]).length < Object.keys(best[1]).length ? p : best),
    undefined,
  )
  const labels: JCardProperty[] = []
  const jsprops: [string, unknown][] = []
  const orgByGroup = new Map<string, string[]>()
  const titlesByGroup: [Obj, string][] = []
  // collected and set once: copying the set per MEMBER or CATEGORIES line is quadratic
  const members: string[] = []
  /** Anniversaries of a kind in the order they came, from the first without a place: each place line takes it. */
  const placeless = new Map<string, { readonly items: { readonly id: string; readonly an: Obj }[]; next: number }>()
  const keywords: string[] = []
  let haveN = false
  let haveKind = false
  for (const prop of props) {
    const [name, params, type] = prop
    const value = prop[3] as JCalValue
    const text = typeof value === 'string' ? value : ''
    const keep = () => b.vCardProps.push(prop)
    const simple = (
      collection: string,
      obj: Obj,
      used: string[],
      contexts = CONTEXTS,
      features?: Readonly<Record<string, string>>,
    ) => {
      const unknown = typeParams(obj, params, contexts, features)
      pref(obj, params)
      leftover(obj, params, ['pref', ...used], unknown)
      return b.add(collection, obj, params)
    }
    switch (name) {
      case 'fn':
        if (prop === mainFn) {
          b.card.name ??= { '@type': 'Name' }
          const nm = b.card.name as Obj
          nm.full = text
          if (Object.keys(params).length > 0) keep()
        } else keep()
        break
      case 'n':
        if (haveN || params.phonetic !== undefined || type !== 'text') {
          keep()
          break
        }
        haveN = true
        {
          const full = (b.card.name as Obj | undefined)?.full
          const nm = nameFrom(value, params)
          if (full !== undefined) nm.full = full
          leftover(nm, params, ['sort-as', 'jscomps'])
          b.card.name = nm
        }
        break
      case 'kind':
        if (haveKind) keep()
        else {
          haveKind = true
          b.card.kind = text.toLowerCase()
        }
        break
      case 'nickname':
        for (const v of prop.slice(3)) simple('nicknames', { '@type': 'Nickname', name: String(v) }, [])
        break
      case 'photo':
      case 'logo':
      case 'sound':
        if (type !== 'uri') keep()
        else simple('media', { '@type': 'Media', ...resource(name, text, params) }, ['mediatype'])
        break
      case 'bday':
      case 'anniversary':
      case 'deathdate': {
        const date = anniversaryDate(type, text, params)
        if (!date) {
          keep()
          break
        }
        const kind = name === 'bday' ? 'birth' : name === 'deathdate' ? 'death' : 'wedding'
        const an: Obj = { '@type': 'Anniversary', kind, date }
        leftover(an, params, ['calscale'])
        const id = b.add('anniversaries', an, params)
        const queue = placeless.get(kind)
        if (queue) queue.items.push({ id, an })
        else placeless.set(kind, { items: [{ id, an }], next: 0 })
        break
      }
      case 'birthplace':
      case 'deathplace': {
        const kind = name === 'birthplace' ? 'birth' : 'death'
        const queue = placeless.get(kind)
        const anniversaries = b.card.anniversaries as Record<string, Obj> | undefined
        // skip one a later PROP-ID replaced
        while (queue && queue.next < queue.items.length) {
          const item = queue.items[queue.next] as { id: string; an: Obj }
          if (anniversaries?.[item.id] === item.an) break
          queue.next++
        }
        const an = queue?.items[queue.next]?.an
        if (
          !an ||
          (type !== 'text' && !(type === 'uri' && text.startsWith('geo:'))) ||
          Object.keys(params).length > 0
        ) {
          keep()
          break
        }
        an.place = type === 'text' ? { '@type': 'Address', full: text } : { '@type': 'Address', coordinates: text }
        ;(queue as { next: number }).next++
        break
      }
      case 'gramgender':
        b.speakToAs().grammaticalGender = text.toLowerCase()
        break
      case 'pronouns':
        simple('pronouns', { '@type': 'Pronouns', pronouns: text }, [])
        break
      case 'adr': {
        const adr = addressFrom(value, params)
        simple('addresses', adr, ['label', 'geo', 'tz', 'cc', 'jscomps'], ADR_CONTEXTS)
        break
      }
      case 'tel':
        simple('phones', { '@type': 'Phone', number: text }, [], CONTEXTS, TEL_FEATURES)
        break
      case 'email':
        simple('emails', { '@type': 'EmailAddress', address: text }, [])
        break
      case 'impp':
      case 'socialprofile': {
        const os: Obj = { '@type': 'OnlineService', vCardName: name }
        if (type === 'uri' || name === 'impp') os.uri = text
        else os.user = text
        if (typeof params['service-type'] === 'string') os.service = params['service-type']
        if (typeof params.username === 'string') os.user = params.username
        simple('onlineServices', os, ['service-type', 'username'])
        break
      }
      case 'lang':
        simple('preferredLanguages', { '@type': 'LanguagePref', language: text }, [])
        break
      case 'language':
        b.card.language = text
        break
      case 'title':
      case 'role': {
        const t: Obj = { '@type': 'Title', kind: name, name: text }
        simple('titles', t, [])
        if (typeof params.group === 'string') titlesByGroup.push([t, params.group])
        break
      }
      case 'org': {
        const parts = Array.isArray(value) ? value.map(String) : [text]
        const org: Obj = { '@type': 'Organization' }
        if (parts[0]) org.name = parts[0]
        if (parts.length > 1) org.units = parts.slice(1).map((u) => ({ '@type': 'OrgUnit', name: u }))
        const sortAs = asList(params['sort-as'])
        if (sortAs[0]) org.sortAs = sortAs[0]
        sortAs.slice(1).forEach((s, i) => {
          const unit = (org.units as Obj[] | undefined)?.[i]
          if (unit && s !== '') unit.sortAs = s
        })
        const id = simple('organizations', org, ['sort-as'])
        if (typeof params.group === 'string') {
          const ids = orgByGroup.get(params.group)
          if (ids) ids.push(id)
          else orgByGroup.set(params.group, [id])
        }
        break
      }
      case 'member':
        members.push(text)
        if (Object.keys(params).length > 0) keep()
        break
      case 'related': {
        b.card.relatedTo ??= {}
        const rel = b.card.relatedTo as Obj
        setOwn(rel, text, { '@type': 'Relation', relation: setOf(asList(params.type)) })
        break
      }
      case 'categories':
        for (const v of prop.slice(3)) keywords.push(String(v))
        if (Object.keys(params).length > 0) keep()
        break
      case 'note': {
        const note: Obj = { '@type': 'Note', note: text }
        if (typeof params.created === 'string') note.created = vcardDateTime(params.created) ?? params.created
        if (params.author !== undefined || params['author-name'] !== undefined) {
          const author: Obj = { '@type': 'Author' }
          if (typeof params['author-name'] === 'string') author.name = params['author-name']
          if (typeof params.author === 'string') author.uri = params.author
          note.author = author
        }
        leftover(note, params, ['created', 'author', 'author-name'])
        b.add('notes', note, params)
        break
      }
      case 'prodid':
        b.card.prodId = text
        break
      case 'rev':
      case 'created':
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text) && Object.keys(params).length === 0)
          b.card[name === 'rev' ? 'updated' : 'created'] = text
        else keep()
        break
      case 'uid':
        b.card.uid = text
        if (type !== 'uri' || Object.keys(params).length > 0) keep()
        break
      case 'url':
      case 'contact-uri':
        simple(
          'links',
          { '@type': 'Link', ...resource(name === 'contact-uri' ? 'contact' : undefined, text, params) },
          ['mediatype'],
        )
        break
      case 'key':
        if (type !== 'uri') keep()
        else simple('cryptoKeys', { '@type': 'CryptoKey', ...resource(undefined, text, params) }, ['mediatype'])
        break
      case 'fburl':
      case 'caluri':
        simple(
          'calendars',
          { '@type': 'Calendar', ...resource(name === 'fburl' ? 'freeBusy' : 'calendar', text, params) },
          ['mediatype'],
        )
        break
      case 'caladruri':
        simple('schedulingAddresses', { '@type': 'SchedulingAddress', uri: text }, [])
        break
      case 'source':
      case 'org-directory': {
        const dir: Obj = { '@type': 'Directory', ...resource(name === 'source' ? 'entry' : 'directory', text, params) }
        if (typeof params.index === 'string' && /^\d+$/.test(params.index)) dir.listAs = Number(params.index)
        simple('directories', dir, ['mediatype', 'index'])
        break
      }
      case 'expertise':
      case 'hobby':
      case 'interest': {
        const info: Obj = { '@type': 'PersonalInfo', kind: name, value: text }
        if (typeof params.level === 'string')
          info.level =
            (name === 'expertise' ? ownValue(LEVELS, params.level.toLowerCase()) : undefined) ??
            params.level.toLowerCase()
        if (typeof params.index === 'string' && /^\d+$/.test(params.index)) info.listAs = Number(params.index)
        leftover(info, params, ['level', 'index'])
        b.add('personalInfo', info, params)
        break
      }
      case 'x-ablabel':
        labels.push(prop)
        break
      case 'jsprop':
        try {
          if (typeof params.jsptr === 'string') jsprops.push([params.jsptr, JSON.parse(text)])
          else keep()
        } catch {
          keep()
        }
        break
      default:
        keep()
    }
  }
  for (const prop of labels) {
    const target = typeof prop[1].group === 'string' ? b.byGroup.get(prop[1].group) : undefined
    if (target && target.label === undefined && Object.keys(prop[1]).length === 1) target.label = String(prop[3])
    else b.vCardProps.push(prop)
  }
  for (const [title, group] of titlesByGroup) {
    const orgs = orgByGroup.get(group)
    if (orgs?.length === 1) title.organizationId = orgs[0]
  }
  if (members.length > 0) b.card.members = setOf(members)
  if (keywords.length > 0) b.card.keywords = setOf(keywords)
  if (b.vCardProps.length > 0) b.card.vCardProps = b.vCardProps
  for (const [ptr, v] of jsprops) setIfAbsent(b.card, ptr, v)
  return b.card as unknown as Card
}
