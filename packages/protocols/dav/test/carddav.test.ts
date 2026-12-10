import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { davFixture, PROPFIND, props, statuses, text } from './support.ts'

const BOOK = '/dav/addressbooks/acct-alice/default/'
const vcf = (uid: string, lines: readonly string[], version = '4.0') =>
  ['BEGIN:VCARD', `VERSION:${version}`, `UID:${uid}`, ...lines, 'END:VCARD', ''].join('\r\n')

const CARDS: Readonly<Record<string, string>> = {
  'ann.vcf': vcf('ann', ['FN:Ann Ångström', 'N:Ångström;Ann;;;', 'EMAIL;TYPE=work:ann@work.test', 'NICKNAME:annie']),
  'bob.vcf': vcf('bob', ['FN:Bob Baker', 'N:Baker;Bob;;;', 'EMAIL;TYPE=home:bob@home.test', 'TEL:+1 555 0100']),
  'cy.vcf': vcf('cy', ['FN:CY', 'N:;Cy;;;', 'EMAIL:cy@work.test']),
}

async function seeded(opts: Parameters<typeof davFixture>[0] = {}) {
  const f = davFixture(opts)
  for (const [name, body] of Object.entries(CARDS)) {
    const res = await f.request('PUT', `${BOOK}${name}`, { body, headers: { 'content-type': 'text/vcard' } })
    assert.equal(res.status, 201, name)
  }
  return f
}

const query = (filter: string, extra = '') =>
  `<card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/></d:prop>${filter}${extra}</card:addressbook-query>`

async function matching(f: Awaited<ReturnType<typeof seeded>>, filter: string): Promise<string[]> {
  const ms = await f.multistatus('REPORT', BOOK, query(filter), { depth: '1' })
  return [...props(ms).keys()].map((h) => h.slice(BOOK.length)).sort()
}

describe('addressbook-query (RFC 6352 §8.6)', () => {
  it('filters on property text with each match type and collation', async () => {
    const f = await seeded()
    const one = (prop: string, match: string, attrs = '') =>
      `<card:filter><card:prop-filter name="${prop}"><card:text-match ${attrs}>${match}</card:text-match></card:prop-filter></card:filter>`
    assert.deepEqual(await matching(f, one('FN', 'ångström')), ['ann.vcf'])
    assert.deepEqual(await matching(f, one('EMAIL', 'bob@home.test', 'match-type="equals"')), ['bob.vcf'])
    assert.deepEqual(await matching(f, one('FN', 'b', 'match-type="starts-with"')), ['bob.vcf'])
    assert.deepEqual(await matching(f, one('EMAIL', '@work.test', 'match-type="ends-with"')), ['ann.vcf', 'cy.vcf'])
    assert.deepEqual(await matching(f, one('FN', 'cy', 'collation="i;octet"')), [])
    assert.deepEqual(await matching(f, one('FN', 'cy', 'collation="i;ascii-casemap"')), ['cy.vcf'])
    assert.deepEqual(await matching(f, one('EMAIL', 'work', 'negate-condition="yes"')), ['bob.vcf'])
    assert.deepEqual(await matching(f, one('N', 'baker;bob')), ['bob.vcf'])
    assert.deepEqual(await matching(f, one('TEL', '555')), ['bob.vcf'])
  })

  it('combines prop-filters, is-not-defined and param-filters', async () => {
    const f = await seeded()
    assert.deepEqual(await matching(f, ''), ['ann.vcf', 'bob.vcf', 'cy.vcf'])
    assert.deepEqual(await matching(f, '<card:filter/>'), ['ann.vcf', 'bob.vcf', 'cy.vcf'])
    assert.deepEqual(await matching(f, '<card:filter><card:prop-filter name="NICKNAME"/></card:filter>'), ['ann.vcf'])
    assert.deepEqual(
      await matching(
        f,
        '<card:filter><card:prop-filter name="NICKNAME"><card:is-not-defined/></card:prop-filter></card:filter>',
      ),
      ['bob.vcf', 'cy.vcf'],
    )
    const two = (test: string) =>
      `<card:filter test="${test}"><card:prop-filter name="FN"><card:text-match>a</card:text-match></card:prop-filter><card:prop-filter name="EMAIL"><card:text-match>work</card:text-match></card:prop-filter></card:filter>`
    assert.deepEqual(await matching(f, two('allof')), ['ann.vcf'])
    assert.deepEqual(await matching(f, two('anyof')), ['ann.vcf', 'bob.vcf', 'cy.vcf'])
    const param = (inner: string, test = 'anyof') =>
      `<card:filter><card:prop-filter name="EMAIL" test="${test}">${inner}</card:prop-filter></card:filter>`
    assert.deepEqual(
      await matching(
        f,
        param(
          '<card:param-filter name="TYPE"><card:text-match match-type="equals">home</card:text-match></card:param-filter>',
        ),
      ),
      ['bob.vcf'],
    )
    assert.deepEqual(await matching(f, param('<card:param-filter name="TYPE"/>')), ['ann.vcf', 'bob.vcf'])
    assert.deepEqual(
      await matching(f, param('<card:param-filter name="TYPE"><card:is-not-defined/></card:param-filter>')),
      ['cy.vcf'],
    )
    assert.deepEqual(
      await matching(
        f,
        param(
          '<card:text-match>ann</card:text-match><card:param-filter name="TYPE"><card:text-match>work</card:text-match></card:param-filter>',
          'allof',
        ),
      ),
      ['ann.vcf'],
    )
  })

  it('reads vCard 3.0 TYPE=pref as a TYPE value, and runs on a single object', async () => {
    const f = await seeded()
    await f.request('PUT', `${BOOK}v3.vcf`, {
      body: vcf('v3', ['FN:Three', 'N:;Three;;;', 'EMAIL;type=INTERNET;type=WORK;type=pref:three@x.test'], '3.0'),
    })
    const pref =
      '<card:filter><card:prop-filter name="EMAIL"><card:param-filter name="TYPE"><card:text-match>pref</card:text-match></card:param-filter></card:prop-filter></card:filter>'
    assert.deepEqual(await matching(f, pref), ['v3.vcf'])
    const one = props(await f.multistatus('REPORT', `${BOOK}v3.vcf`, query(pref)))
    assert.deepEqual([...one.keys()], [`${BOOK}v3.vcf`])
    const none = props(await f.multistatus('REPORT', `${BOOK}ann.vcf`, query(pref)))
    assert.equal(none.size, 0)
  })

  it('refuses an address-data it cannot write before reading any card', async () => {
    const f = davFixture()
    const res = await f.request('REPORT', BOOK, {
      body: '<card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><card:address-data content-type="text/vcards"/></d:prop></card:addressbook-query>',
    })
    assert.equal(res.status, 403)
    assert.match(await res.text(), /supported-address-data/)
  })

  it('truncates at CARDDAV:limit with a 507 for the collection (RFC 6352 §8.6.1)', async () => {
    const f = await seeded()
    const ms = await f.multistatus(
      'REPORT',
      BOOK,
      query('', '<card:limit><card:nresults>2</card:nresults></card:limit>'),
    )
    assert.equal(props(ms).size, 3)
    assert.equal(statuses(ms).get(BOOK), 507)
    assert.equal(
      (
        await f.request('REPORT', BOOK, {
          body: query('', '<card:limit><card:nresults>x</card:nresults></card:limit>'),
        })
      ).status,
      400,
    )
  })

  it('refuses unknown collations, match types, tests and nameless filters', async () => {
    const f = await seeded()
    const res = await f.request('REPORT', BOOK, {
      body: query(
        '<card:filter><card:prop-filter name="FN"><card:text-match collation="i;klingon">a</card:text-match></card:prop-filter></card:filter>',
      ),
    })
    assert.equal(res.status, 403)
    assert.match(await res.text(), /supported-collation/)
    for (const filter of [
      '<card:filter><card:prop-filter name="FN"><card:text-match match-type="regex">a</card:text-match></card:prop-filter></card:filter>',
      '<card:filter test="some"><card:prop-filter name="FN"/></card:filter>',
      '<card:filter><card:prop-filter/></card:filter>',
      '<card:filter><card:prop-filter name="FN"><card:param-filter/></card:prop-filter></card:filter>',
    ])
      assert.equal((await f.request('REPORT', BOOK, { body: query(filter) })).status, 400, filter)
  })
})

describe('addressbook-multiget (RFC 6352 §8.7) and address-data (§10.4)', () => {
  const multiget = (hrefs: readonly string[], data = '<card:address-data/>') =>
    `<card:addressbook-multiget xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/>${data}</d:prop>${hrefs.map((h) => `<d:href>${h}</d:href>`).join('')}</card:addressbook-multiget>`

  it('returns the stored bytes of each named card and 404 for the others', async () => {
    const f = await seeded()
    const ms = await f.multistatus(
      'REPORT',
      BOOK,
      multiget([
        `${BOOK}ann.vcf`,
        `${BOOK}none.vcf`,
        '/dav/addressbooks/acct-alice/other/x.vcf',
        `http://dav.test${BOOK}bob.vcf`,
      ]),
    )
    const p = props(ms)
    assert.equal(
      text(
        p.get(`${BOOK}ann.vcf`)?.get('{urn:ietf:params:xml:ns:carddav}address-data')?.el as never,
        '{urn:ietf:params:xml:ns:carddav}address-data',
      ) || (p.get(`${BOOK}ann.vcf`)?.get('{urn:ietf:params:xml:ns:carddav}address-data')?.el.children[0] as string),
      CARDS['ann.vcf'],
    )
    assert.ok(p.get(`http://dav.test${BOOK}bob.vcf`))
    const st = statuses(ms)
    assert.equal(st.get(`${BOOK}none.vcf`), 404)
    assert.equal(st.get('/dav/addressbooks/acct-alice/other/x.vcf'), 404)
    assert.equal((await f.request('REPORT', BOOK, { body: multiget(['http://[bad']) })).status, 400)
    const all = props(
      await f.multistatus(
        'REPORT',
        BOOK,
        `<card:addressbook-multiget xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:allprop/><d:href>${BOOK}bob.vcf</d:href></card:addressbook-multiget>`,
      ),
    )
    assert.ok(all.get(`${BOOK}bob.vcf`)?.has('{DAV:}getetag'))
    const only = statuses(await f.multistatus('REPORT', `${BOOK}bob.vcf`, multiget([`${BOOK}ann.vcf`])))
    assert.equal(only.get(`${BOOK}ann.vcf`), 404)
  })

  it('converts to vCard 3.0 and selects properties', async () => {
    const f = await seeded()
    const data = (attrs: string, inner = '') => {
      const ms = f.multistatus(
        'REPORT',
        BOOK,
        multiget([`${BOOK}ann.vcf`], `<card:address-data ${attrs}>${inner}</card:address-data>`),
      )
      return ms.then(
        (m) =>
          props(m).get(`${BOOK}ann.vcf`)?.get('{urn:ietf:params:xml:ns:carddav}address-data')?.el.children[0] as string,
      )
    }
    const v3 = await data('content-type="text/vcard" version="3.0"')
    assert.match(v3, /^BEGIN:VCARD\r\nVERSION:3.0\r\n/)
    assert.match(v3, /FN:Ann Ångström/)
    assert.equal(await data('version="4.0"'), CARDS['ann.vcf'])
    const some = await data('', '<card:prop name="FN"/><card:prop name="EMAIL" novalue="yes"/>')
    assert.match(some, /FN:Ann/)
    assert.match(some, /EMAIL;TYPE=work:\r\n/)
    assert.doesNotMatch(some, /NICKNAME/)
    assert.equal(await data('', '<card:allprop/>'), CARDS['ann.vcf'])
    for (const attrs of ['content-type="application/vcard+json"', 'version="2.1"']) {
      const res = await f.request('REPORT', BOOK, {
        body: multiget([`${BOOK}ann.vcf`], `<card:address-data ${attrs}/>`),
      })
      assert.equal(res.status, 403)
      assert.match(await res.text(), /supported-address-data/)
    }
  })

  it('serves stored bytes without a codec, and 501 for property selection', async () => {
    const f = await seeded()
    const none = davFixture({ world: f.world, vcard: undefined })
    const ms = await none.multistatus(
      'REPORT',
      BOOK,
      multiget([`${BOOK}ann.vcf`], '<card:address-data version="3.0"/>'),
    )
    assert.equal(
      props(ms).get(`${BOOK}ann.vcf`)?.get('{urn:ietf:params:xml:ns:carddav}address-data')?.el.children[0],
      CARDS['ann.vcf'],
    )
    assert.equal(
      (
        await none.request('REPORT', BOOK, {
          body: multiget([`${BOOK}ann.vcf`], '<card:address-data><card:prop name="FN"/></card:address-data>'),
        })
      ).status,
      501,
    )
    assert.equal(
      await (await none.request('GET', `${BOOK}ann.vcf`, { headers: { accept: 'text/vcard; version=3.0' } })).text(),
      CARDS['ann.vcf'],
    )
  })
})

describe('GET content negotiation (RFC 6352 §5.1.1)', () => {
  it('serves the stored version unless Accept prefers another', async () => {
    const f = await seeded()
    const get = (accept?: string) => f.request('GET', `${BOOK}ann.vcf`, { headers: accept ? { accept } : {} })
    assert.equal(await (await get()).text(), CARDS['ann.vcf'])
    assert.equal(await (await get('text/vcard; version=4.0')).text(), CARDS['ann.vcf'])
    const v3 = await get('text/vcard;version=3.0;q=0.9, text/vcard;version=4.0;q=0.5, text/html')
    assert.equal(v3.headers.get('content-type'), 'text/vcard; charset=utf-8; version=3.0')
    assert.match(await v3.text(), /VERSION:3.0/)
    assert.equal(await (await get('text/vcard; version="3.0"; q=0, text/plain')).text(), CARDS['ann.vcf'])
  })

  it('stores vCard 3.0 as written and converts it up on request', async () => {
    const f = davFixture()
    const v3 = vcf('old', ['FN:Old Timer', 'N:Timer;Old;;;', 'TEL;TYPE=CELL:+15550100'], '3.0')
    assert.equal(
      (await f.request('PUT', `${BOOK}old.vcf`, { body: v3, headers: { 'content-type': 'text/x-vcard' } })).status,
      201,
    )
    assert.equal(await (await f.request('GET', `${BOOK}old.vcf`)).text(), v3)
    assert.match(
      await (await f.request('GET', `${BOOK}old.vcf`, { headers: { accept: 'text/vcard; version=4.0' } })).text(),
      /VERSION:4.0/,
    )
    const ms = props(await f.multistatus('PROPFIND', `${BOOK}old.vcf`, PROPFIND('card:address-data'), { depth: '0' }))
    assert.equal(ms.get(`${BOOK}old.vcf`)?.get('{urn:ietf:params:xml:ns:carddav}address-data')?.el.children[0], v3)
  })
})
