/**
 * Default value types of vCard 4.0 properties (RFC 6350 §6, RFC 6474, RFC 6715, RFC 8605, RFC 9554, RFC 9555 §3.2.1)
 * and the Apple extensions the codec reads. Unlisted properties without VALUE are `unknown` (RFC 7095 §5).
 */
export const VCARD4_DEFAULT_TYPES: ReadonlyMap<string, string> = new Map([
  ['source', 'uri'],
  ['kind', 'text'],
  ['xml', 'text'],
  ['fn', 'text'],
  ['n', 'text'],
  ['nickname', 'text'],
  ['photo', 'uri'],
  ['bday', 'date-and-or-time'],
  ['anniversary', 'date-and-or-time'],
  ['gender', 'text'],
  ['adr', 'text'],
  ['tel', 'text'],
  ['email', 'text'],
  ['impp', 'uri'],
  ['lang', 'language-tag'],
  ['tz', 'text'],
  ['geo', 'uri'],
  ['title', 'text'],
  ['role', 'text'],
  ['logo', 'uri'],
  ['org', 'text'],
  ['member', 'uri'],
  ['related', 'uri'],
  ['categories', 'text'],
  ['note', 'text'],
  ['prodid', 'text'],
  ['rev', 'timestamp'],
  ['sound', 'uri'],
  ['uid', 'uri'],
  ['clientpidmap', 'text'],
  ['url', 'uri'],
  ['version', 'text'],
  ['key', 'uri'],
  ['fburl', 'uri'],
  ['caladruri', 'uri'],
  ['caluri', 'uri'],
  ['birthplace', 'text'],
  ['deathplace', 'text'],
  ['deathdate', 'date-and-or-time'],
  ['expertise', 'text'],
  ['hobby', 'text'],
  ['interest', 'text'],
  ['org-directory', 'uri'],
  ['contact-uri', 'uri'],
  ['created', 'timestamp'],
  ['gramgender', 'text'],
  ['language', 'language-tag'],
  ['pronouns', 'text'],
  ['socialprofile', 'uri'],
  ['jsprop', 'text'],
  ['x-ablabel', 'text'],
  ['x-addressbookserver-kind', 'text'],
  ['x-addressbookserver-member', 'uri'],
])

/**
 * vCard 3.0 (RFC 2426 §3) defaults where they differ from 4.0, plus the 3.0-only properties. Binary media
 * (ENCODING=b) are read as `data:` URIs, GEO as a `geo:` URI and REV/BDAY into the 4.0 types.
 */
export const VCARD3_DEFAULT_TYPES: ReadonlyMap<string, string> = new Map([
  ...VCARD4_DEFAULT_TYPES,
  ['tz', 'utc-offset'],
  ['geo', 'float'],
  ['uid', 'text'],
  ['key', 'text'],
  ['label', 'text'],
  ['mailer', 'text'],
  ['sort-string', 'text'],
  ['class', 'text'],
  ['name', 'text'],
  ['profile', 'text'],
])

/** Structured values (`;`-separated components) and whether a component may hold a `,` list. */
export const VCARD_STRUCTURED: ReadonlyMap<string, 'list' | 'single'> = new Map([
  ['n', 'list'],
  ['adr', 'list'],
  ['org', 'single'],
  ['gender', 'single'],
  ['clientpidmap', 'single'],
])

/** `,`-separated lists of text values. */
export const VCARD_MULTI_VALUED: ReadonlySet<string> = new Set(['nickname', 'categories'])

/** Binary-capable media properties: ENCODING=b in 3.0, `data:` URIs in 4.0. */
export const VCARD_MEDIA: ReadonlyMap<string, string> = new Map([
  ['photo', 'image'],
  ['logo', 'image'],
  ['sound', 'audio'],
  ['key', 'application'],
])

/** Parameters whose value is a `,` list even inside quotes (RFC 6350 §5.6, 5.9; `TYPE="work,voice"`). */
export const VCARD_LIST_PARAMS: ReadonlySet<string> = new Set(['type', 'sort-as'])
