import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Card, VCardDocument } from '#groupware'
import { fromJSContact, parseVCard, serializeVCard, toJSContact } from '#groupware'
import { contains, dec, sameTree, vcard } from './support/codec.ts'
import { assertLinear } from './support/linear.ts'

const card = (...lines: string[]) => toJSContact(parseVCard(vcard('4.0', ...lines)))
const text = (doc: VCardDocument) => dec(serializeVCard(doc)).replaceAll('\r\n ', '')
/** vCard → JSContact → vCard gives the same jCard, up to property order (lossless). */
const lossless = (version: '3.0' | '4.0', ...lines: string[]) => {
  const doc = parseVCard(vcard(version, ...lines))
  const out = fromJSContact(toJSContact(doc), version)
  const sorted = (d: VCardDocument) =>
    d.card[1].map((p) => [
      p[0],
      Object.fromEntries(Object.entries(p[1]).map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v])),
      ...p.slice(2),
    ])
  assert.ok(sameTree(sorted(out), sorted(doc)), `${JSON.stringify(out.card)}\n${JSON.stringify(doc.card)}`)
  return out
}

describe('vCard → JSContact → vCard (RFC 9555), property by property', () => {
  it('is lossless for a full vCard 4.0', () => {
    lossless(
      '4.0',
      'UID:urn:uuid:1',
      'KIND:individual',
      'FN;X-SRC=a:Jane Doe',
      'N;SORT-AS="Doe,Jane":Doe;Jane;Q,R;Dr.;PhD',
      'NICKNAME:JD',
      'NICKNAME;TYPE=work;PREF=2:Boss',
      'PHOTO;MEDIATYPE=image/png:https://x/p.png',
      'LOGO:https://x/l.png',
      'SOUND:https://x/s.ogg',
      'BDAY;CALSCALE=gregorian:19800102',
      'BIRTHPLACE:Earth',
      'DEATHDATE:--0102',
      'DEATHPLACE;VALUE=uri:geo:1,2',
      'ANNIVERSARY:2001',
      'ANNIVERSARY:200102',
      'GRAMGENDER:FEMININE',
      'PRONOUNS;PREF=1:she/her',
      'ADR;TYPE=home;LABEL="1 Main St\\nTown";GEO="geo:1,2";TZ=Europe/Paris;CC=FR:;Apt 1;1 Main St;Town;;75001;France',
      'TEL;VALUE=uri;TYPE=cell,text,iphone:tel:+33-1',
      'TEL;TYPE=fax,work:+33 2',
      'EMAIL;TYPE=work;PREF=1:jane@work.example',
      'item1.EMAIL;TYPE=home:jane@home.example',
      'item1.X-ABLabel:Old',
      'IMPP;PREF=1;SERVICE-TYPE=XMPP;USERNAME=jane:xmpp:jane@x',
      'SOCIALPROFILE;SERVICE-TYPE=Mastodon:https://m/@jane',
      'SOCIALPROFILE;VALUE=text;SERVICE-TYPE=Other:janedoe',
      'LANG;TYPE=work;PREF=1:fr',
      'LANGUAGE:fr',
      'TITLE:CTO',
      'g1.ROLE:Lead',
      'g1.ORG;SORT-AS="Acme,Lab":Acme;Lab;Unit',
      'ORG:Other',
      'ORG:;OnlyUnit',
      'MEMBER:urn:uuid:2',
      'RELATED;TYPE=friend,colleague:urn:uuid:3',
      'RELATED;VALUE=text:my deputy',
      'CATEGORIES:a,b',
      'NOTE;CREATED=20221123T150132Z;AUTHOR-NAME=John;AUTHOR=mailto:j@x:Hello',
      'NOTE:Plain',
      'PRODID:-//x//EN',
      'REV:20240101T000000Z',
      'CREATED:20230101T000000Z',
      'URL;TYPE=work;MEDIATYPE=text/html:https://x',
      'CONTACT-URI:mailto:c@x',
      'KEY;MEDIATYPE=application/pgp-keys:https://x/k',
      'FBURL;PREF=1:https://x/fb',
      'CALURI:https://x/cal',
      'CALADRURI;PREF=2:mailto:jane@x',
      'SOURCE:https://x/src.vcf',
      'ORG-DIRECTORY;INDEX=1;PREF=1:ldap://x',
      'EXPERTISE;LEVEL=expert;INDEX=1:chemistry',
      'HOBBY;LEVEL=high:reading',
      'INTEREST;LEVEL=medium;INDEX=2:music',
      'GENDER:F',
      'X-CUSTOM;X-P=1:raw\\,kept',
      'CLIENTPIDMAP:1;urn:uuid:4',
    )
  })

  it('reads the JSContact forms of the vCard', () => {
    const c = card(
      'FN:Jane',
      'N:Doe;Jane;;;;Smith;III',
      'ADR;TYPE=billing;JSCOMPS="s,\\, ;3;s, ;4":;;;Town;Region;;',
      'ADR:;;;;;;;;;;12;Main;;;;;;',
      'TEL:+1',
      'item2.TEL:+2',
      'item2.X-ABLabel;X-A=1:label with param',
      'item3.X-ABLabel:no match',
      'BDAY;VALUE=text:circa 1800',
      'BDAY:---02',
      'ANNIVERSARY:20240101T000000Z',
      'ANNIVERSARY:20240101T0000',
      'DEATHPLACE:Nowhere',
      'BIRTHPLACE;VALUE=uri:https://not-geo',
      'KEY;VALUE=text:raw key',
      'PHOTO;VALUE=text:none',
      'REV:2024',
      'CREATED;X-A=1:20230101T000000Z',
      'N:Second;N',
      'N;PHONETIC=jyut:x;y',
      'KIND:org',
      'KIND:group',
      'UID;VALUE=text:plain-uid',
      'MEMBER;PREF=1:urn:uuid:9',
      'CATEGORIES;X-A=1:q',
      'JSPROP;JSPTR="example.com:x":{"a":1}',
      'JSPROP;JSPTR="phones/phone1/example.com:y":true',
      'JSPROP;JSPTR="no/parent":1',
      'JSPROP;JSPTR="name":"not applied"',
      'JSPROP:no pointer',
      'JSPROP;JSPTR="bad":{',
      'EXPERTISE;LEVEL=x-odd:things',
      'FN;LANGUAGE=fr:Jeanne',
      'FN;X-A=1:Jane again',
    )
    assert.deepEqual(
      c.name?.components?.map((x) => [x.kind, x.value]),
      [
        ['surname', 'Doe'],
        ['given', 'Jane'],
        ['surname2', 'Smith'],
        ['generation', 'III'],
      ],
    )
    const adrs = Object.values(c.addresses ?? {})
    assert.deepEqual(adrs[0], {
      '@type': 'Address',
      components: [
        { '@type': 'AddressComponent', kind: 'locality', value: 'Town' },
        { '@type': 'AddressComponent', kind: 'separator', value: ' ' },
        { '@type': 'AddressComponent', kind: 'region', value: 'Region' },
      ],
      isOrdered: true,
      defaultSeparator: ', ',
      contexts: { billing: true },
    })
    assert.deepEqual(
      adrs[1]?.components?.map((x) => [x.kind, x.value]),
      [
        ['number', '12'],
        ['name', 'Main'],
      ],
    )
    assert.equal(c.phones?.phone2?.label, undefined)
    assert.deepEqual(
      Object.values(c.anniversaries ?? {}).map((a) => a.date),
      [{ '@type': 'Timestamp', utc: '2024-01-01T00:00:00Z' }],
    )
    assert.equal(c.kind, 'org')
    assert.equal(c.uid, 'plain-uid')
    assert.deepEqual(c.members, { 'urn:uuid:9': true })
    assert.deepEqual(c.keywords, { q: true })
    assert.deepEqual(c['example.com:x'], { a: 1 })
    const phone = c.phones?.phone1 as unknown as Record<string, unknown> | undefined
    assert.equal(phone?.['example.com:y'], true)
    assert.equal(c.name?.full, 'Jane')
    assert.equal(c.personalInfo?.info1?.level, 'x-odd')
    const kept = (c.vCardProps ?? []).map((p) => p[0]).sort()
    assert.deepEqual(kept, [
      'anniversary',
      'bday',
      'bday',
      'birthplace',
      'categories',
      'created',
      'deathplace',
      'fn',
      'fn',
      'jsprop',
      'jsprop',
      'key',
      'kind',
      'member',
      'n',
      'n',
      'photo',
      'rev',
      'uid',
      'x-ablabel',
      'x-ablabel',
    ])
  })

  it('writes cards made in JMAP: PROP-ID, labels, derived FN, unknown properties', () => {
    const c = {
      '@type': 'Card',
      version: '2.0',
      name: {
        '@type': 'Name',
        components: [
          { kind: 'title', value: 'Dr.' },
          { kind: 'given', value: 'Ann' },
          { kind: 'surname', value: 'Lee' },
        ],
      },
      emails: {
        work: { '@type': 'EmailAddress', address: 'ann@work', label: 'Office', contexts: { work: true }, pref: 1 },
        e2: { '@type': 'EmailAddress', address: 'ann@home', label: 'Home', vCardParams: { group: 'item1' } },
        e3: { '@type': 'EmailAddress', address: 'ann@other', label: 'Other' },
      },
      onlineServices: {
        o1: { '@type': 'OnlineService', uri: 'https://s', user: 'ann', service: 'S' },
        o2: { '@type': 'OnlineService', service: 'T' },
      },
      media: { m1: { '@type': 'Media', uri: 'https://x/p' } },
      anniversaries: {
        a1: { '@type': 'Anniversary', kind: 'birth', date: { year: 1980 }, place: { coordinates: 'geo:1,2' } },
        a2: { '@type': 'Anniversary', kind: 'death', date: { month: 2 } },
        a3: { '@type': 'Anniversary', kind: 'wedding', date: { year: 2001, month: 2 } },
      },
      speakToAs: { '@type': 'SpeakToAs', pronouns: { p1: { '@type': 'Pronouns', pronouns: 'she/her' } } },
      personalInfo: { i1: { '@type': 'PersonalInfo', kind: 'expertise', value: 'x', level: 'odd' } },
      relatedTo: { 'urn:uuid:1': { '@type': 'Relation' } },
      'example.com:a/b': 1,
    } as unknown as Card
    const out = text(fromJSContact(c, '4.0'))
    for (const l of [
      'FN;DERIVED=TRUE:Dr. Ann Lee',
      'N:Lee;Ann;;Dr.;',
      'item2.EMAIL;PROP-ID=work;TYPE=work;PREF=1:ann@work',
      'item2.X-ABLABEL:Office',
      'item1.EMAIL;PROP-ID=e2:ann@home',
      'item1.X-ABLABEL:Home',
      'item3.EMAIL;PROP-ID=e3:ann@other',
      'SOCIALPROFILE;PROP-ID=o1;SERVICE-TYPE=S;USERNAME=ann:https://s',
      'SOCIALPROFILE;PROP-ID=o2;SERVICE-TYPE=T;VALUE=text:',
      'PHOTO;PROP-ID=m1:https://x/p',
      'BDAY;PROP-ID=a1:1980',
      'BIRTHPLACE;VALUE=uri:geo:1,2',
      'ANNIVERSARY;PROP-ID=a3:2001-02',
      'PRONOUNS;PROP-ID=p1:she/her',
      'EXPERTISE;PROP-ID=i1;LEVEL=odd:x',
      'RELATED:urn:uuid:1',
      'JSPROP;JSPTR="example.com:a~1b":1',
    ])
      assert.ok(out.includes(`${l}\r\n`), `${l} in ${out}`)
    assert.doesNotMatch(out, /DEATHDATE/)
    const ordered = text(
      fromJSContact(
        {
          '@type': 'Card',
          version: '2.0',
          name: {
            '@type': 'Name',
            isOrdered: true,
            defaultSeparator: ', ',
            components: [
              { kind: 'surname', value: 'Lee' },
              { kind: 'given', value: 'Ann' },
              { kind: 'separator', value: ' / ' },
              { kind: 'given2', value: 'B' },
            ],
          },
        } as Card,
        '4.0',
      ),
    )
    assert.match(ordered, /FN;DERIVED=TRUE:Lee\\, Ann \/ B/)
    assert.match(ordered, /N;JSCOMPS="s,\\, ;0;1;s, \/ ;2":Lee;Ann;B;;/)
    assert.match(text(fromJSContact({ '@type': 'Card', version: '2.0' } as Card, '3.0')), /\r\nFN:\r\n/)
  })

  it('writes RFC 9554 addresses with legacy slots, and ordered ones', () => {
    const adr = (a: object) =>
      text(
        fromJSContact(
          { '@type': 'Card', version: '2.0', addresses: { a1: { '@type': 'Address', ...a } } } as unknown as Card,
          '4.0',
        ),
      )
    assert.match(
      adr({
        components: [
          { kind: 'number', value: '54321' },
          { kind: 'name', value: 'Oak St' },
          { kind: 'floor', value: '2' },
          { kind: 'locality', value: 'Reston' },
        ],
      }),
      /ADR;PROP-ID=a1:;2;54321 Oak St;Reston;;;;;;2;54321;Oak St;;;;;;\r\n/,
    )
    assert.match(
      adr({
        isOrdered: true,
        components: [
          { kind: 'number', value: '1' },
          { kind: 'separator', value: ' ' },
          { kind: 'name', value: 'Main' },
          { kind: 'locality', value: 'X' },
        ],
      }),
      /ADR;PROP-ID=a1;JSCOMPS=";10;s, ;11;3":;;1 Main;X;;;;;;;1;Main;;;;;;\r\n/,
    )
    assert.match(
      adr({
        isOrdered: true,
        components: [
          { kind: 'name', value: 'Main' },
          { kind: 'locality', value: 'X' },
        ],
      }),
      /ADR;PROP-ID=a1;JSCOMPS=";2;3":;;Main;X;;;\r\n/,
    )
    assert.match(
      adr({
        components: [
          { kind: 'name', value: 'A' },
          { kind: 'name', value: 'B' },
        ],
      }),
      /ADR;PROP-ID=a1:;;A,B;;;;\r\n/,
    )
  })

  it('keeps vCard 3.0 cards lossless, Apple labels and groups included', () => {
    lossless(
      '3.0',
      'N:Doe;John;;;',
      'FN:John Doe',
      'item1.EMAIL;type=INTERNET;type=pref:j@x',
      'item1.X-ABLabel:_$!<Other>!$_',
      'item2.TEL:+1',
      'item2.X-ABLabel:Mobile',
      'X-ADDRESSBOOKSERVER-KIND:group',
      'X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:1',
      'UID:abc',
      'PHOTO;ENCODING=b;TYPE=JPEG:AAEC',
    )
    const c = toJSContact(parseVCard(vcard('3.0', 'FN:x', 'item1.EMAIL:a@b', 'item1.X-ABLabel:Work')))
    assert.equal(contains({ emails: { email1: { address: 'a@b', label: 'Work' } } }, c), null)
  })
})

describe('JSContact edge cases', () => {
  it('reads lookup tables and keys from the data as own properties only', () => {
    const c = card('FN:a', 'EMAIL;TYPE=constructor;PROP-ID=__proto__:a@example.com', 'RELATED;TYPE=friend:__proto__')
    const email = Object.getOwnPropertyDescriptor(c.emails ?? {}, '__proto__')?.value
    assert.equal(email?.address, 'a@example.com')
    assert.equal(email?.contexts, undefined)
    assert.deepEqual(email?.vCardParams, { type: 'constructor' })
    assert.ok(c.relatedTo && Object.hasOwn(c.relatedTo, '__proto__'))
    const out = text(
      fromJSContact(
        {
          '@type': 'Card',
          version: '2.0',
          phones: { p: { '@type': 'Phone', number: '1', contexts: { toString: true }, features: { valueOf: true } } },
          personalInfo: { i: { '@type': 'PersonalInfo', kind: 'expertise', value: 'x', level: 'constructor' } },
        } as Card,
        '4.0',
      ),
    )
    assert.ok(out.includes('TEL;PROP-ID=p;TYPE=toString,valueOf:1'), out)
    assert.ok(out.includes('EXPERTISE;PROP-ID=i;LEVEL=constructor:x'), out)
  })

  it('pairs BIRTHPLACE and DEATHPLACE lines with anniversaries in linear time', () => {
    const places = (n: number) => {
      const lines = Array.from({ length: n }, (_, i) => [
        `BDAY:2000${String((i % 12) + 1).padStart(2, '0')}01`,
        `BIRTHPLACE:p${i}`,
      ])
      const c = card('FN:a', ...lines.map((l) => l[0] as string), ...lines.map((l) => l[1] as string))
      const all = Object.values(c.anniversaries ?? {})
      assert.equal(all.length, n)
      assert.equal(all.at(-1)?.place?.full, `p${n - 1}`)
    }
    assertLinear(places, 2000, 'each place line does not scan every anniversary')
    const c = card(
      'FN:a',
      'DEATHPLACE:early',
      'BDAY:20000101',
      'DEATHDATE:20800101',
      'DEATHPLACE:x',
      'BIRTHPLACE;LANGUAGE=en:y',
      'BIRTHPLACE:z',
    )
    const [birth, death] = Object.values(c.anniversaries ?? {})
    assert.equal(birth?.place?.full, 'z')
    assert.equal(death?.place?.full, 'x')
    assert.deepEqual(
      c.vCardProps?.map((p) => p[0]),
      ['deathplace', 'birthplace'],
    )
  })

  it('gives a place to the anniversary a repeated PROP-ID kept', () => {
    const c = card('FN:a', 'BDAY;PROP-ID=b:20000101', 'BDAY;PROP-ID=b:20010101', 'BIRTHPLACE:x')
    assert.deepEqual(
      Object.values(c.anniversaries ?? {}).map((a) => [a.date, a.place?.full]),
      [[{ '@type': 'PartialDate', year: 2001, month: 1, day: 1 }, 'x']],
    )
  })

  it('reads an N value of many surnames in linear time', () => {
    const name = (n: number) => {
      const surnames = Array.from({ length: n }, (_, i) => `s${i}`).join(',')
      const second = Array.from({ length: n }, (_, i) => `t${i}`).join(',')
      const c = card('FN:a', `N:${surnames},${second};g;;;;${second};`)
      assert.equal(c.name?.components?.filter((x) => x.kind === 'surname').length, n)
    }
    assertLinear(name, 10_000, 'each surname is not looked up in every second surname')
  })

  it('reads many ORG lines of one property group in linear time', () => {
    const orgs = (n: number) => {
      const c = card('FN:a', 'g.TITLE:t', ...Array.from({ length: n }, (_, i) => `g.ORG:o${i}`))
      assert.equal(Object.keys(c.organizations ?? {}).length, n)
      assert.equal(
        Object.values(c.titles ?? {})[0]?.organizationId,
        undefined,
        'a title of many organizations names none',
      )
    }
    assertLinear(orgs, 10_000, 'each ORG line does not copy the group so far')
  })

  it('reads a group of many MEMBER and CATEGORIES lines in linear time', () => {
    const group = (n: number) => {
      const lines = Array.from({ length: n }, (_, i) => [`MEMBER:urn:uuid:m${i}`, `CATEGORIES:c${i}`]).flat()
      const c = card('KIND:group', 'FN:g', ...lines)
      assert.equal(Object.keys(c.members ?? {}).length, n)
      assert.equal(Object.keys(c.keywords ?? {}).length, n)
    }
    assertLinear(group, 2000, 'each line does not copy the members and keywords so far')
  })

  const doc = (...props: unknown[]): VCardDocument =>
    ({ version: '4.0', card: ['vcard', [['version', {}, 'text', '4.0'], ...props]] }) as unknown as VCardDocument

  it('reads hand-built jCard values and invalid JSCOMPS', () => {
    const c = toJSContact(
      doc(
        ['n', { jscomps: 'x;0' }, 'text', 'Single'],
        ['adr', { jscomps: ';9' }, 'text', 'Street only'],
        ['adr', { jscomps: ';0,5' }, 'text', ['Box']],
        ['adr', { jscomps: ';q' }, 'text', ['Box']],
        ['bday', {}, 'timestamp', '2024-01-01T00:00:00'],
        ['tel', { type: ['work', 'home'] }, 'text', '+1'],
        ['email', { type: ['x-a', 'x-b'] }, 'text', 'a@b'],
      ),
    )
    assert.deepEqual(c.emails?.email1?.vCardParams, { type: ['x-a', 'x-b'] })
    assert.deepEqual(c.name?.components, [{ '@type': 'NameComponent', kind: 'surname', value: 'Single' }])
    assert.deepEqual(
      Object.values(c.addresses ?? {}).map((a) => a.components),
      [
        [{ '@type': 'AddressComponent', kind: 'postOfficeBox', value: 'Street only' }],
        [{ '@type': 'AddressComponent', kind: 'postOfficeBox', value: 'Box' }],
        [{ '@type': 'AddressComponent', kind: 'postOfficeBox', value: 'Box' }],
      ],
    )
    assert.deepEqual(c.phones?.phone1?.contexts, { work: true, private: true })
    assert.deepEqual(
      (c.vCardProps ?? []).map((p) => p[0]),
      ['bday'],
    )
  })

  it('writes what JMAP clients may send: unknown contexts and features, partial objects', () => {
    const out = text(
      fromJSContact(
        {
          '@type': 'Card',
          version: '2.0',
          name: { '@type': 'Name', sortAs: { surname: 'Lee' } },
          phones: { phone1: { '@type': 'Phone', number: '+1', contexts: { x: true }, features: { y: true } } },
          organizations: {
            org1: { '@type': 'Organization', units: [{ name: 'Unit' }] },
            org2: { '@type': 'Organization' },
          },
          directories: {
            dir1: { '@type': 'Directory', kind: 'directory', uri: 'ldap://d', mediaType: 'text/directory' },
          },
          cryptoKeys: { key1: { '@type': 'CryptoKey', uri: 'https://k', mediaType: 'application/pgp-keys' } },
          addresses: { addr1: { '@type': 'Address', isOrdered: true } },
          anniversaries: {
            anniv1: {
              '@type': 'Anniversary',
              kind: 'birth',
              date: { '@type': 'Timestamp', utc: '1980-01-01T00:00:00Z' },
              place: { full: 'Town' },
            },
            anniv2: { '@type': 'Anniversary', kind: 'wedding' },
            anniv3: { '@type': 'Anniversary', kind: 'death', date: { year: 2050 }, place: { full: 'Moon' } },
          },
          links: { link1: { '@type': 'Link', uri: 'https://x', mediaType: 'text/html' } },
          media: { media1: { '@type': 'Media', kind: 'logo', uri: 'https://x/l' } },
        } as unknown as Card,
        '4.0',
      ),
    )
    for (const l of [
      'N;SORT-AS=Lee:;;;;',
      'TEL;TYPE=x,y:+1',
      'ORG:;Unit',
      'ADR;JSCOMPS=:;;;;;;',
      'BDAY;VALUE=timestamp:19800101T000000Z',
      'BIRTHPLACE:Town',
      'DEATHPLACE:Moon',
      'ORG:',
      'KEY;MEDIATYPE=application/pgp-keys:https://k',
      'ORG-DIRECTORY;MEDIATYPE=text/directory:ldap://d',
      'URL;MEDIATYPE=text/html:https://x',
      'LOGO:https://x/l',
    ])
      assert.ok(out.includes(`${l}\r\n`), `${l} in ${out}`)
    assert.doesNotMatch(out, /ANNIVERSARY/)
    const twice = text(
      fromJSContact(
        {
          '@type': 'Card',
          version: '2.0',
          name: {
            '@type': 'Name',
            isOrdered: true,
            components: [
              { kind: 'given', value: 'A' },
              { kind: 'given', value: 'A' },
              { kind: 'x-odd', value: 'B' },
            ],
          },
        } as unknown as Card,
        '4.0',
      ),
    )
    assert.match(twice, /N;JSCOMPS=";1;1,1":;A,A;;;\r\n/)
  })
})
