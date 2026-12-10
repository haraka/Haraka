import type { JCalValue, VCardDocument } from '../content-line.ts'
import type { CardIndex } from '../parsed.ts'

const flat = (v: JCalValue): string[] =>
  Array.isArray(v) ? v.flatMap(flat) : v === null || v === '' ? [] : [String(v)]

/** CardIndex of a vCard (09 §4): `name` is the UID fallback for a card without one. */
export function cardIndex(doc: VCardDocument, name: string): CardIndex {
  const props = doc.card[1]
  const values = (n: string) => props.filter((p) => p[0] === n).flatMap((p) => p.slice(3).flatMap(flat))
  const first = (n: string) => values(n)[0]
  const nParts = props.find((p) => p[0] === 'n')?.[3]
  const nName = Array.isArray(nParts) ? [3, 1, 2, 0].flatMap((i) => flat(nParts[i] ?? '')).join(' ') : ''
  const emails = values('email').map((e) => e.toLowerCase())
  const fullName = first('fn') || nName || first('org') || emails[0] || ''
  const text = ['fn', 'n', 'nickname', 'org', 'title', 'email', 'tel', 'adr', 'note', 'categories']
    .flatMap(values)
    .map((v) => v.toLowerCase())
  return {
    kind: 'addressbook',
    uid: first('uid') ?? name,
    version: doc.version,
    cardKind: (first('kind') ?? first('x-addressbookserver-kind') ?? 'individual').toLowerCase(),
    fullName,
    emails,
    phones: values('tel'),
    members: [...values('member'), ...values('x-addressbookserver-member')],
    text: [...new Set(text)].join('\n'),
  }
}
