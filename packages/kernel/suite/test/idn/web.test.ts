import assert from 'node:assert/strict'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import { assertAscii } from './support/ascii.ts'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { bug } from './support/bug.ts'

/** Area H: virtual host names, autoconfig, autodiscover, MTA-STS policy and certificate names for an IDN domain. */

let bed: Bed
before(async () => {
  bed = await startBed()
  await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  await bed.operator.directory.createPrincipal({
    kind: 'individual',
    name: 'anna',
    emails: [`anna@${IDN.a}`],
    password: 'anna-idn-password-1',
  })
})
after(async () => {
  await bed.close()
})

/** One HTTP/1.1 request on a raw socket, so the Host header can hold any bytes. */
function raw(request: string): Promise<{ status: number; body: string; head: string }> {
  return new Promise((resolve) => {
    const socket = net.connect(bed.server.http?.port as number, '127.0.0.1')
    let data = ''
    socket.setEncoding('utf8')
    socket.on('data', (d) => {
      data += d
    })
    socket.on('close', () => {
      const [head = '', ...rest] = data.split('\r\n\r\n')
      resolve({ status: Number(head.split(' ')[1]), body: rest.join('\r\n\r\n'), head })
    })
    socket.write(request, 'utf8')
    setTimeout(() => socket.destroy(), 1000)
  })
}
const get = (host: string, path: string) => raw(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)

describe('H: HTTP virtual hosts', () => {
  it('serves the webmail for the A-label host name a browser sends', async () => {
    assert.equal((await get(IDN.a, '/webmail/')).status, 200)
  })

  it('serves the MTA-STS policy on mta-sts.<A-label> with the mail host', async () => {
    const r = await get(`mta-sts.${IDN.a}`, '/.well-known/mta-sts.txt')
    assert.equal(r.status, 200)
    assert.match(r.body, /version: STSv1/)
    assert.match(r.body, /mx: mail\.suite\.test/)
  })

  it('sets no cookie Domain attribute, so a session cookie is bound to the exact A-label host', async () => {
    const res = await fetch(`${bed.url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: IDN.a },
      body: JSON.stringify({ username: 'anna', password: 'anna-idn-password-1' }),
    })
    assert.equal(res.status, 200)
    for (const c of res.headers.getSetCookie()) assert.doesNotMatch(c, /;\s*Domain=/i, c)
  })
})

describe('H: client autoconfiguration', () => {
  const config = (host: string, address: string) =>
    get(host, `/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(address)}`)

  it('answers for the A-label address with the A-label domain', async () => {
    const r = await config(`autoconfig.${IDN.a}`, `anna@${IDN.a}`)
    assert.equal(r.status, 200)
    assert.match(r.body, new RegExp(`<domain>${IDN.a}</domain>`))
  })

  for (const [label, domain] of [
    ['the U-label address', IDN.u],
    ['the upper-case U-label address', IDN.upper.toUpperCase()],
    ['the NFD U-label address', IDN.nfd],
  ] as const) {
    bug('IDN-WEB-1', `Thunderbird autoconfig answers 404 for ${label} (the address as the user typed it)`, async () => {
      const r = await config(`autoconfig.${IDN.a}`, `anna@${domain}`)
      assert.equal(r.status, 200)
    })
  }

  it('the autoconfig document names only ASCII host names', async () => {
    const r = await config(`autoconfig.${IDN.a}`, `anna@${IDN.a}`)
    assertAscii(r.body)
  })

  const autodiscover = (address: string) => {
    const xml = `<?xml version="1.0" encoding="utf-8"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006"><Request><EMailAddress>${address}</EMailAddress><AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request></Autodiscover>`
    return raw(
      `POST /autodiscover/autodiscover.xml HTTP/1.1\r\nHost: autodiscover.${IDN.a}\r\nContent-Type: text/xml\r\nContent-Length: ${Buffer.byteLength(xml)}\r\nConnection: close\r\n\r\n${xml}`,
    )
  }

  it('Outlook autodiscover answers for the A-label address', async () => {
    const r = await autodiscover(`anna@${IDN.a}`)
    assert.equal(r.status, 200)
    assert.doesNotMatch(r.body, /<Error/)
  })

  bug('IDN-WEB-1', 'Outlook autodiscover answers an error for the U-label address', async () => {
    const r = await autodiscover(`anna@${IDN.u}`)
    assert.doesNotMatch(r.body, /<Error/)
  })
})

describe('H: certificate orders (ACME dry run: no CA is configured, so a valid order is answered 503)', () => {
  const order = async (...names: string[]) =>
    (await bed.operator.raw('POST', '/onboard/certificates', { names })).status

  it('passes the name check for an A-label host name', async () => {
    assert.equal(await order(`mail.${IDN.a}`), 503)
  })

  bug(
    'IDN-ACME-1',
    'a certificate name under an IDN top-level domain (xn--...) is refused as "not a DNS name"',
    async () => {
      assert.equal(await order('mail.example.xn--zckzah'), 503)
    },
  )

  bug(
    'IDN-ACME-1',
    'a certificate name in U-label form is refused instead of being ordered as its A-label',
    async () => {
      assert.equal(await order(`mail.${IDN.u}`), 503)
    },
  )
})
