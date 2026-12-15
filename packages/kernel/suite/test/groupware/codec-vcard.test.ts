import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { JCardProperty, VCardDocument } from '#groupware'
import { GroupwareError, parseVCard, serializeVCard } from '#groupware'
import {
  basicDateTime,
  vcardDate,
  vcardDateAndOrTime,
  vcardDateTime,
  vcardTime,
} from '../../src/groupware/codec/vcard.ts'
import { crlf, dec, enc, sameTree, vcard } from './support/codec.ts'

/** RFC 6350 and RFC 2426 examples, extracted from the RFC text (fixtures/rfc-corpus.json). */
const corpus = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures/rfc-corpus.json'), 'utf8'),
) as Record<string, string[]>

const props = (doc: VCardDocument) => doc.card[1].slice(1)
const unfold = (b: Uint8Array) => dec(b).replaceAll('\r\n ', '')
const invalid = (f: () => unknown, reason: string) =>
  assert.throws(f, (e: unknown) => e instanceof GroupwareError && e.code === 'GW_INVALID_DATA' && e.reason === reason)

/** RFC 6350 §6.2.4 and friends abbreviate data URIs as "<...remainder...>"; the shape still parses. */
const roundTrips = (doc: VCardDocument) => {
  for (const v of ['3.0', '4.0'] as const) {
    const again = parseVCard(serializeVCard(doc, v))
    if (v === doc.version) assert.ok(sameTree(again.card, doc.card), `${v}: ${JSON.stringify(again.card)}`)
    else assert.equal(again.version, v)
  }
}

describe('vCard dates (RFC 6350 §4.3, RFC 7095 §3.5)', () => {
  it('converts the RFC 7095 tables between basic and extended form', () => {
    const dates: [string, string][] = [
      ['19850412', '1985-04-12'],
      ['1985-04', '1985-04'],
      ['1985', '1985'],
      ['--0412', '--04-12'],
      ['--04', '--04'],
      ['---12', '---12'],
    ]
    for (const [basic, ext] of dates) {
      assert.equal(vcardDate(basic), ext)
      assert.equal(vcardDate(ext), ext)
      assert.equal(basicDateTime(ext), basic)
    }
    const times: [string, string][] = [
      ['232050', '23:20:50'],
      ['2320', '23:20'],
      ['23', '23'],
      ['-2050', '-20:50'],
      ['-20', '-20'],
      ['--50', '--50'],
      ['102200Z', '10:22:00Z'],
      ['102200-0800', '10:22:00-08:00'],
      ['1022+04', '10:22+04'],
    ]
    for (const [basic, ext] of times) assert.equal(vcardTime(basic), ext)
    const dateTimes: [string, string][] = [
      ['19850412T232050', '1985-04-12T23:20:50'],
      ['19850412T232050Z', '1985-04-12T23:20:50Z'],
      ['19850412T232050+0400', '1985-04-12T23:20:50+04:00'],
      ['--0412T2320', '--04-12T23:20'],
      ['---12T2320', '---12T23:20'],
    ]
    for (const [basic, ext] of dateTimes) {
      assert.equal(vcardDateTime(basic), ext)
      assert.equal(basicDateTime(ext), basic)
    }
    assert.equal(vcardDateAndOrTime('T102200'), 'T10:22:00')
    assert.equal(basicDateTime('T10:22:00'), 'T102200')
    for (const bad of ['1985T10', '19850412T-20', 'x', '19850412Tx']) assert.equal(vcardDateTime(bad), null)
    assert.equal(vcardDateAndOrTime('Tx'), null)
    assert.equal(vcardDate('1985-1-1'), null)
    assert.equal(vcardTime('x'), null)
  })
})

describe('vCard parse and serialise (RFC 6350, RFC 2426, RFC 7095)', () => {
  it('refuses a property name or group that would change the structure it writes', () => {
    const syntax = (e: unknown) => e instanceof GroupwareError && e.reason === 'syntax'
    const withProp = (prop: JCardProperty): VCardDocument => ({ version: '4.0', card: ['vcard', [prop]] })
    for (const name of ['end', 'BEGIN', 'x;y', 'x:y'])
      assert.throws(() => serializeVCard(withProp([name, {}, 'text', 'VCARD'])), syntax, name)
    assert.throws(() => serializeVCard(withProp(['note', { group: 'a:b' }, 'text', 'x'])), syntax)
    assert.throws(() => serializeVCard(withProp(['note', { 'p;q': 'v' }, 'text', 'x'])), syntax)
  })

  for (const [i, src] of (corpus['rfc6350-vcards'] ?? []).entries())
    it(`round-trips RFC 6350 vCard example ${i + 1}`, () => roundTrips(parseVCard(enc(crlf(src)))))
  for (const [i, src] of (corpus['rfc2426-vcards'] ?? []).entries())
    it(`round-trips RFC 2426 vCard example ${i + 1}`, () => {
      const doc = parseVCard(enc(crlf(src)))
      assert.equal(doc.version, '3.0')
      roundTrips(doc)
    })
  for (const [version, key] of [
    ['4.0', 'rfc6350-properties'],
    ['3.0', 'rfc2426-properties'],
  ] as const)
    for (const line of corpus[key] ?? [])
      it(`round-trips vCard ${version} ${line.split(/[;:\n]/)[0]} example ${JSON.stringify(line.slice(0, 40))}`, () =>
        roundTrips(parseVCard(vcard(version, ...line.split('\n')))))

  it('reads the RFC 7095 §3.3.1.3 structured values and groups', () => {
    const doc = parseVCard(
      vcard(
        '4.0',
        'CONTACT.FN:Mr. John Q. Public\\, Esq.',
        'ADR:;;My Street,Left Side,Second Shack;Hometown;PA;18252;U.S.A.',
        'GENDER:F;grrrl',
        'GENDER:M',
        'ORG:ABC\\, Inc.',
        'N;SORT-AS="Harten,Rene":van der Harten;Rene;J.;Sir;R.D.O.N.',
      ),
    )
    assert.deepEqual(props(doc), [
      ['fn', { group: 'contact' }, 'text', 'Mr. John Q. Public, Esq.'],
      ['adr', {}, 'text', ['', '', ['My Street', 'Left Side', 'Second Shack'], 'Hometown', 'PA', '18252', 'U.S.A.']],
      ['gender', {}, 'text', ['F', 'grrrl']],
      ['gender', {}, 'text', 'M'],
      ['org', {}, 'text', 'ABC, Inc.'],
      ['n', { 'sort-as': ['Harten', 'Rene'] }, 'text', ['van der Harten', 'Rene', 'J.', 'Sir', 'R.D.O.N.']],
    ])
    assert.match(unfold(serializeVCard(doc)), /\r\ncontact\.FN:Mr\. John Q\. Public\\, Esq\.\r\n/)
  })

  it('keeps unknown properties raw (RFC 7095 §5.3) and types extension values it knows', () => {
    const doc = parseVCard(
      vcard(
        '4.0',
        'X-COFFEE-DATA:Stenophylla;Guinea\\,Africa',
        'GENDER;X-PROBABILITY=0.8:M',
        'X-KARMA;VALUE=integer:95',
        'X-T;VALUE=boolean:FALSE',
        'X-F;VALUE=float:1.5',
        'X-O;VALUE=utc-offset:-0500',
        'X-D;VALUE=date:19960415',
      ),
    )
    assert.deepEqual(props(doc), [
      ['x-coffee-data', {}, 'unknown', 'Stenophylla;Guinea\\,Africa'],
      ['gender', { 'x-probability': '0.8' }, 'text', 'M'],
      ['x-karma', {}, 'integer', 95],
      ['x-t', {}, 'boolean', false],
      ['x-f', {}, 'float', 1.5],
      ['x-o', {}, 'utc-offset', '-05:00'],
      ['x-d', {}, 'date', '1996-04-15'],
    ])
    const out = unfold(serializeVCard(doc))
    for (const l of [
      'X-COFFEE-DATA:Stenophylla;Guinea\\,Africa',
      'X-KARMA;VALUE=integer:95',
      'X-T;VALUE=boolean:FALSE',
      'X-F;VALUE=float:1.5',
      'X-O;VALUE=utc-offset:-0500',
      'X-D;VALUE=date:19960415',
    ])
      assert.ok(out.includes(`${l}\r\n`), l)
  })

  it('keeps a value that does not fit its type as unknown', () => {
    const doc = parseVCard(vcard('4.0', 'BDAY:sometime', 'REV:yesterday', 'X-I;VALUE=integer:many'))
    assert.deepEqual(props(doc), [
      ['bday', {}, 'unknown', 'sometime'],
      ['rev', {}, 'unknown', 'yesterday'],
      ['x-i', {}, 'unknown', 'many'],
    ])
  })

  it('maps vCard 3.0 to 4.0 types and back', () => {
    const doc = parseVCard(
      vcard(
        '3.0',
        'item1.EMAIL;type=INTERNET;type=WORK;type=pref:john@acme.com',
        'TEL;CELL;VOICE:+1 555 1234',
        'TEL;TYPE=pref:+1 555 0000',
        'BDAY;X-APPLE-OMIT-YEAR=1604:1604-03-15',
        'BDAY;VALUE=date:1980-01-02',
        'REV:2008-04-24T19:52:43Z',
        'REV;VALUE=date:2008-04-24',
        'GEO:37.386013;-122.082932',
        'GEO:bad',
        'TZ:-05:00',
        'PHOTO;ENCODING=b;TYPE=JPEG:AAEC',
        'LOGO;ENCODING=BASE64;TYPE=image/png:AAEC',
        'SOUND;ENCODING=b:AAEC',
        'KEY;ENCODING=b:AAEC',
        'KEY:-----BEGIN PGP',
        'PHOTO;VALUE=uri:http://x/p.jpg',
        'X-ADDRESSBOOKSERVER-KIND:group',
        'X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:abc',
        'UID:abc-123',
      ),
    )
    assert.equal(doc.version, '3.0')
    assert.deepEqual(props(doc), [
      ['email', { type: ['internet', 'work'], group: 'item1', pref: '1' }, 'text', 'john@acme.com'],
      ['tel', { type: ['cell', 'voice'] }, 'text', '+1 555 1234'],
      ['tel', { pref: '1' }, 'text', '+1 555 0000'],
      ['bday', {}, 'date-and-or-time', '--03-15'],
      ['bday', {}, 'date-and-or-time', '1980-01-02'],
      ['rev', {}, 'timestamp', '2008-04-24T19:52:43Z'],
      ['rev', {}, 'date-and-or-time', '2008-04-24'],
      ['geo', {}, 'uri', 'geo:37.386013,-122.082932'],
      ['geo', {}, 'unknown', 'bad'],
      ['tz', {}, 'utc-offset', '-05:00'],
      ['photo', {}, 'uri', 'data:image/jpeg;base64,AAEC'],
      ['logo', {}, 'uri', 'data:image/png;base64,AAEC'],
      ['sound', {}, 'uri', 'data:;base64,AAEC'],
      ['key', {}, 'uri', 'data:;base64,AAEC'],
      ['key', {}, 'text', '-----BEGIN PGP'],
      ['photo', {}, 'uri', 'http://x/p.jpg'],
      ['kind', {}, 'text', 'group'],
      ['member', {}, 'uri', 'urn:uuid:abc'],
      ['uid', {}, 'text', 'abc-123'],
    ])
    const v3 = unfold(serializeVCard(doc))
    for (const l of [
      'VERSION:3.0',
      'item1.EMAIL;TYPE=internet,work,pref:john@acme.com',
      'TEL;TYPE=pref:+1 555 0000',
      'BDAY;X-APPLE-OMIT-YEAR=1604:1604-03-15',
      'BDAY:1980-01-02',
      'REV:2008-04-24T19:52:43Z',
      'GEO:37.386013;-122.082932',
      'TZ:-05:00',
      'PHOTO;ENCODING=b;TYPE=JPEG:AAEC',
      'LOGO;ENCODING=b;TYPE=PNG:AAEC',
      'SOUND;ENCODING=b:AAEC',
      'KEY;ENCODING=b:AAEC',
      'KEY;VALUE=text:-----BEGIN PGP',
      'PHOTO;VALUE=uri:http://x/p.jpg',
      'X-ADDRESSBOOKSERVER-KIND:group',
      'X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:abc',
      'UID:abc-123',
    ])
      assert.ok(v3.includes(`${l}\r\n`), `${l} in ${v3}`)
    const v4 = unfold(serializeVCard(doc, '4.0'))
    for (const l of [
      'VERSION:4.0',
      'item1.EMAIL;TYPE=internet,work;PREF=1:john@acme.com',
      'BDAY:--0315',
      'GEO:geo:37.386013,-122.082932',
      'TZ;VALUE=utc-offset:-0500',
      'PHOTO:data:image/jpeg;base64,AAEC',
      'KIND:group',
      'MEMBER:urn:uuid:abc',
      'UID;VALUE=text:abc-123',
    ])
      assert.ok(v4.includes(`${l}\r\n`), `${l} in ${v4}`)
    assert.ok(sameTree(parseVCard(serializeVCard(doc)).card, doc.card))
  })

  it('writes 4.0-only forms for 3.0 clients: tel: URIs as text, PREF other than 1 dropped', () => {
    const doc = parseVCard(
      vcard(
        '4.0',
        'TEL;VALUE=uri;PREF=2:tel:+1-555',
        'EMAIL;PREF=1;TYPE=work:a@x',
        'GEO:geo:1,2;crs=wgs84',
        'X-T;VALUE=date-time:20240101T101010Z',
      ),
    )
    const v3 = unfold(serializeVCard(doc, '3.0'))
    assert.ok(v3.includes('\r\nTEL:+1-555\r\n'), v3)
    assert.ok(v3.includes('\r\nEMAIL;TYPE=work,pref:a@x\r\n'), v3)
    assert.ok(v3.includes('\r\nGEO:1;2\r\n'), v3)
    assert.ok(v3.includes('\r\nX-T;VALUE=date-time:2024-01-01T10:10:10Z\r\n'), v3)
  })

  it('writes a 4.0 URI UID as the 3.0 text UID (RFC 2426 §3.6.7)', () => {
    for (const uid of ['ann', 'urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6']) {
      const v3 = unfold(serializeVCard(parseVCard(vcard('4.0', `UID:${uid}`, 'FN:Ann')), '3.0'))
      assert.ok(v3.includes(`\r\nUID:${uid}\r\n`), v3)
      assert.equal(parseVCard(enc(v3)).card[1].find((p) => p[0] === 'uid')?.[3], uid)
    }
  })

  it('tolerates a missing VERSION (read as 3.0) and refuses other versions', () => {
    assert.equal(parseVCard(enc('BEGIN:VCARD\nFN:x\nEND:VCARD\n')).version, '3.0')
    invalid(() => parseVCard(vcard('2.1' as '3.0', 'FN:x')), 'version')
  })

  for (const [src, why] of [
    ['FN:x\r\nEND:VCARD\r\n', 'no BEGIN'],
    ['BEGIN:VCARD\r\nFN:x\r\n', 'no END'],
    ['BEGIN:VCARD\r\n', 'a lone BEGIN'],
    ['', 'empty input'],
    ['BEGIN:VCARD\r\nBEGIN:VCARD\r\nEND:VCARD\r\nEND:VCARD\r\n', 'a nested vCard'],
    ['BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', 'an iCalendar object'],
    ['BEGIN:VCARD\r\nEND:VCALENDAR\r\n', 'a mismatched END'],
  ] as const)
    it(`refuses ${why}`, () => invalid(() => parseVCard(enc(src)), 'syntax'))

  it('writes the version first, groups as prefixes and folds long lines', () => {
    const doc: VCardDocument = {
      version: '4.0',
      card: [
        'vcard',
        [
          ['version', {}, 'text', '4.0'],
          ['note', { group: 'g1', 'x-a': ['b', 'c'] }, 'text', 'n'.repeat(90)] as JCardProperty,
        ],
      ],
    }
    const out = dec(serializeVCard(doc))
    assert.match(out, /^BEGIN:VCARD\r\nVERSION:4\.0\r\ng1\.NOTE;X-A=b,c:n+\r\n n+\r\nEND:VCARD\r\n$/)
  })
})
