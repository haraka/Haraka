import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { domainToASCII, domainToUnicode } from 'node:url'
import { runAuthCli } from '#auth'
import { assertAscii } from './support/ascii.ts'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { bug } from './support/bug.ts'

/** Area A: registering an IDN as a domain (admin API, admin pages' validator, CLI). */

const CJK = '例え.テスト'
const ARABIC = 'مثال.إختبار'
const CASES = {
  ulabel: IDN.u,
  upper: IDN.upper,
  nfd: IDN.nfd,
  cjk: CJK,
  arabic: ARABIC,
} as const

let bed: Bed
before(async () => {
  bed = await startBed()
})
after(async () => {
  await bed.close()
})

const put = (name: string, body: object = { tenant: null, kind: 'local' }) =>
  bed.operator.raw('PUT', `/directory/domains/${encodeURIComponent(name)}`, body)
const get = (name: string) => bed.operator.raw('GET', `/directory/domains/${encodeURIComponent(name)}`)
const names = async (): Promise<string[]> =>
  ((await (await bed.operator.raw('GET', '/directory/domains')).json()) as { items: { name: string }[] }).items.map(
    (d) => d.name,
  )

describe('expected values come from node:url', () => {
  it('maps every form of the reference domain to one A-label', () => {
    for (const form of [IDN.u, IDN.upper, IDN.nfd, IDN.a, 'XN--BCHER-KVA.EXAMPLE'])
      assert.equal(domainToASCII(form), IDN.a, form)
    assert.equal(domainToUnicode(IDN.a), IDN.u)
    assert.equal(domainToASCII(CJK), 'xn--r8jz45g.xn--zckzah')
    assert.equal(domainToASCII(ARABIC), 'xn--mgbh0fb.xn--kgbechtv')
  })
})

describe('A: domain registration over the admin API', () => {
  it('stores the A-label, lower case, for an A-label in any case', async () => {
    const res = await put('XN--Bcher-KVA.Example')
    assert.equal(res.status, 200)
    assert.equal(((await res.json()) as { name: string }).name, IDN.a)
  })

  it('the same A-label twice is one domain', async () => {
    await put(IDN.a)
    await put(IDN.a)
    assert.equal((await names()).filter((n) => n === IDN.a).length, 1)
  })

  for (const [label, form] of Object.entries(CASES)) {
    bug(
      'IDN-DOM-1',
      `PUT /directory/domains/${label} is refused ("not a domain name") instead of stored as its A-label`,
      async () => {
        const res = await put(form)
        assert.equal(res.status, 200, await res.text())
        assert.equal(((await res.json()) as { name: string }).name, domainToASCII(form))
      },
    )
  }

  bug('IDN-DOM-2', 'GET of a domain by its U-label does not find the domain registered as the A-label', async () => {
    await put(IDN.a)
    const res = await get(IDN.u)
    assert.equal(res.status, 200)
    assert.equal(((await res.json()) as { name: string }).name, IDN.a)
  })

  bug(
    'IDN-DOM-2',
    'DELETE of a domain by its U-label does not remove the domain registered as the A-label',
    async () => {
      await put('xn--mnchen-3ya.example')
      const res = await bed.operator.raw('DELETE', `/directory/domains/${encodeURIComponent('münchen.example')}`)
      assert.ok(res.status < 300, `status ${res.status}`)
      assert.equal((await names()).includes('xn--mnchen-3ya.example'), false)
    },
  )

  bug(
    'IDN-DOM-1',
    'an alias domain pointing at the U-label of a local domain is refused ("not a domain name")',
    async () => {
      await put(IDN.a)
      const res = await put('alias-u.example', { tenant: null, kind: 'alias', aliasOf: IDN.u })
      assert.equal(res.status, 200, await res.text())
      assert.equal(((await res.json()) as { aliasOf: string }).aliasOf, IDN.a)
    },
  )

  it('an alias domain pointing at the A-label of a local domain, and a relay domain with an A-label, are stored', async () => {
    await put(IDN.a)
    assert.equal((await put('alias-a.example', { tenant: null, kind: 'alias', aliasOf: IDN.a })).status, 200)
    assert.equal((await put('xn--mnchen-3ya.example', { tenant: null, kind: 'relay' })).status, 200)
  })

  it('refuses a space, a bidi override and an empty label with a 400 that names the input', async () => {
    for (const bad of ['ex ample.com', 'bücher\u202e.example', 'a..example.com']) {
      const res = await put(bad)
      assert.equal(res.status, 400, `${JSON.stringify(bad)}: ${res.status}`)
      assert.match(await res.text(), /not a domain name/)
    }
    assert.equal(
      (await names()).some((n) => /\s|\u202e|\.\./.test(n)),
      false,
    )
  })

  bug('IDN-DOM-3', 'a label of 64 octets is accepted as a domain (RFC 5890 §2.3.2.1: at most 63)', async () => {
    const res = await put(`${'a'.repeat(64)}.example`)
    assert.equal(res.status, 400)
  })

  bug(
    'IDN-DOM-4',
    'an xn-- label that is not valid Punycode (xn--a) is accepted as a domain (RFC 5891 §4.4, RFC 3492)',
    async () => {
      const res = await put('xn--a.example')
      assert.equal(res.status, 400)
    },
  )

  it('refuses an xn-- label with a trailing hyphen pair (xn--zz--)', async () => {
    assert.equal((await put('xn--zz--.example')).status, 400)
  })

  bug(
    'IDN-DOM-5',
    'the refusal of a bad name says only "not a domain name": no reason (disallowed character, label length, bad xn--)',
    async () => {
      const res = await put('ex ample.com')
      const { detail } = (await res.json()) as { detail: string }
      assert.match(detail.replace('ex ample.com', ''), /space|character|label|invalid/i)
    },
  )

  bug('IDN-DOM-6', 'the doctor/records routes answer 400 with no detail for a U-label name', async () => {
    await put(IDN.a)
    const res = await bed.operator.raw('GET', `/onboard/domains/${encodeURIComponent(IDN.u)}/records`)
    assert.equal(res.status, 200, await res.text())
  })

  it('records and doctor for the A-label name every DNS name by its A-label', async () => {
    await put(IDN.a)
    const records = (await (await bed.operator.raw('GET', `/onboard/domains/${IDN.a}/records`)).json()) as {
      records: { name: string; value: string }[]
    }
    assert.ok(records.records.length >= 4)
    for (const r of records.records) {
      assertAscii(r.name, r.name)
      assertAscii(r.value, r.value)
    }
    assert.ok(
      records.records.some((r) => r.name === IDN.a),
      'an apex record',
    )
    assert.ok(records.records.some((r) => r.name === `_dmarc.${IDN.a}`))
    bed.zone.asked.length = 0
    await bed.operator.raw('GET', `/onboard/domains/${IDN.a}/doctor`)
    assert.ok(bed.zone.asked.length > 0)
    for (const q of bed.zone.asked) assertAscii(q.name, `${q.type} ${q.name}`)
  })
})

describe('A: domain registration by CLI (haraka domain add)', () => {
  let root: string
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-idn-cli-'))
    fs.mkdirSync(path.join(root, 'config'))
    fs.writeFileSync(path.join(root, 'config', 'auth.ini'), '[main]\nscrypt_cost=10\nscram_iterations=4096\n')
  })
  after(() => fs.rmSync(root, { recursive: true, force: true }))

  async function cli(...args: string[]) {
    let out = ''
    let err = ''
    const code = await runAuthCli(['-c', root, ...args], {
      out: (t) => {
        out += t
      },
      err: (t) => {
        err += t
      },
    })
    return { code, out, err }
  }

  it('domain add of the A-label stores it and lists it', async () => {
    assert.equal((await cli('domain', 'add', IDN.a)).code, 0)
    assert.match((await cli('domain', 'list')).out, new RegExp(`^${IDN.a}\\tlocal`, 'm'))
  })

  for (const [label, form] of Object.entries(CASES)) {
    bug('IDN-DOM-7', `domain add ${label} stores the name as typed instead of its A-label`, async () => {
      const r = await cli('domain', 'add', form)
      assert.equal(r.code, 0, r.err)
      const list = (await cli('domain', 'list')).out
      assert.match(list, new RegExp(`^${domainToASCII(form)}\\t`, 'm'))
      assert.doesNotMatch(list, new RegExp(`^${form.normalize('NFC')}\\t`, 'm'))
    })
  }

  bug('IDN-DOM-7', 'domain add accepts a 64-octet label, a space and an undecodable xn-- label', async () => {
    for (const bad of [`${'a'.repeat(64)}.example`, 'ex ample.com', 'xn--a.example']) {
      const r = await cli('domain', 'add', bad)
      assert.notEqual(r.code, 0, `${bad} accepted`)
    }
  })

  bug(
    'IDN-DOM-7',
    'domain add --alias-of with the U-label of an existing domain makes an alias to a name that does not exist',
    async () => {
      await cli('domain', 'add', IDN.a)
      const r = await cli('domain', 'add', 'alias.example', '--alias-of', IDN.u)
      const list = (await cli('domain', 'list')).out
      assert.match(list, new RegExp(`^alias\\.example\\talias\\t${IDN.a}$`, 'm'), list)
      assert.equal(r.code, 0)
    },
  )
})
