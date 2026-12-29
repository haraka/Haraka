import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { assertAscii, isAscii } from './support/ascii.ts'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { jmap, accountId, mailOf, waitForSubject } from './support/jmap.ts'
import { startTestMx, type TestMx } from './support/mx.ts'
import { plain, SmtpClient } from './support/wire.ts'

/** Area F: DKIM, SPF, DMARC and Authentication-Results for IDN domains. */

/** A public address: SPF is skipped for private ones, and for the documentation ranges. */
const PEER_IP = '93.184.216.34'
const ANNA = { username: 'anna', password: 'anna-idn-password-1' }
const BEN = { username: 'ben', password: 'ben-idn-password-1' }

let bed: Bed
let relay: TestMx
let dkimName = ''
let dkimValue = ''

before(async () => {
  relay = await startTestMx({ smtputf8: true })
  bed = await startBed({
    relayPort: relay.port,
    files: { 'spf.ini': '[skip]\nrelaying=false\n', 'auth_results.ini': '[skip]\nrelaying=false\n' },
  })
  const op = bed.operator
  await op.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  for (const who of [ANNA, BEN])
    await op.directory.createPrincipal({
      kind: 'individual',
      name: who.username,
      emails: [`${who.username}@${IDN.a}`],
      password: who.password,
    })
  const key = (await (
    await op.raw('POST', `/onboard/domains/${IDN.a}/dkim`, { algorithm: 'ed25519-sha256' })
  ).json()) as {
    record: { name: string; value: string }
  }
  dkimName = key.record.name
  dkimValue = key.record.value
  bed.zone.publish(dkimName, 'TXT', dkimValue)
  bed.zone.publish(IDN.a, 'TXT', `v=spf1 ip4:${PEER_IP} -all`)
  bed.zone.publish(`_dmarc.${IDN.a}`, 'TXT', 'v=DMARC1; p=none; adkim=s; aspf=s')
})
after(async () => {
  await bed.close()
  await relay.close()
})

const ar = async (subject: string): Promise<string> => {
  for (let i = 0; i < 50; i++) {
    const id = await accountId(bed, BEN)
    const [, got] = await jmap(bed, BEN, [
      ['Email/query', { accountId: id, filter: { subject } }, 'q'],
      [
        'Email/get',
        {
          accountId: id,
          '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: ['header:Authentication-Results:asText:all'],
        },
        'g',
      ],
    ])
    const row = got?.[1].list?.[0]
    if (row) return (row['header:Authentication-Results:asText:all'] as string[]).join('\n')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return ''
}

async function inbound(mailFrom: string, from: string, subject: string, extraHeaders = ''): Promise<void> {
  const c = await SmtpClient.injected(bed.server, 'mx', PEER_IP)
  try {
    await c.ehlo()
    const utf8 = !isAscii(`${mailFrom}${from}`)
    assert.match((await c.cmd(`MAIL FROM:<${mailFrom}>${utf8 ? ' SMTPUTF8' : ''}`)).text, /^250 /)
    assert.match((await c.cmd(`RCPT TO:<ben@${IDN.a}>`)).text, /^250 /)
    assert.match(
      (
        await c.data(
          `${extraHeaders}From: ${from}\nTo: ben@${IDN.a}\nSubject: ${subject}\nMessage-ID: <${subject}@example.org>\nDate: Mon, 28 Dec 2026 10:00:00 +0000\n\nbody\n`,
        )
      ).text,
      /^250 /,
    )
  } finally {
    c.close()
  }
}

describe('F: SPF and DMARC of inbound mail', () => {
  it('A-label MAIL FROM and From: SPF and DMARC pass, every lookup is ASCII', async () => {
    bed.zone.asked.length = 0
    await inbound(`x@${IDN.a}`, `x@${IDN.a}`, 'f-a-a')
    const text = await ar('f-a-a')
    assert.match(text, /spf=pass/, text)
    assert.match(text, /dmarc=pass/, text)
    for (const q of bed.zone.asked) assertAscii(q.name, `${q.type} ${q.name}`)
  })

  it('SPF for a U-label MAIL FROM (SMTPUTF8) is evaluated against the A-label record', async () => {
    bed.zone.asked.length = 0
    await inbound(`x@${IDN.u}`, `x@${IDN.u}`, 'f-u-u')
    const text = await ar('f-u-u')
    assert.match(text, /spf=pass/, text)
    for (const q of bed.zone.asked) assertAscii(q.name, `${q.type} ${q.name}`)
  })

  it('DMARC alignment of an A-label MAIL FROM with a U-label From header passes', async () => {
    await inbound(`x@${IDN.a}`, `x@${IDN.u}`, 'f-a-u')
    const text = await ar('f-a-u')
    assert.match(text, /dmarc=pass/, text)
  })

  it('DMARC alignment of a U-label MAIL FROM with an A-label From header passes', async () => {
    await inbound(`x@${IDN.u}`, `x@${IDN.a}`, 'f-u-a')
    const text = await ar('f-u-a')
    assert.match(text, /dmarc=pass/, text)
  })

  it('DMARC for a From header in upper case / NFD of the domain finds the policy', async () => {
    await inbound(`x@${IDN.a}`, `x@${IDN.nfd}`, 'f-a-nfd')
    const text = await ar('f-a-nfd')
    assert.match(text, /dmarc=pass/, text)
  })

  it('writes header.from of a U-label From as the A-label', async () => {
    const text = await ar('f-a-u')
    assert.match(text, new RegExp(`header\\.from=${IDN.a}`), text)
  })
})

describe('F: DKIM signing of outbound mail', () => {
  async function submit(subject: string): Promise<string> {
    const c = await SmtpClient.connect(bed.port('submission'))
    await c.ehlo()
    await c.cmd(`AUTH PLAIN ${plain(ANNA.username, ANNA.password)}`)
    await c.cmd(`MAIL FROM:<anna@${IDN.a}>`)
    await c.cmd('RCPT TO:<out@example.net>')
    assert.match(
      (
        await c.data(
          `From: Anna <anna@${IDN.a}>\nTo: out@example.net\nSubject: ${subject}\nMessage-ID: <${subject}@${IDN.a}>\nDate: Mon, 28 Dec 2026 10:00:00 +0000\n\nbody\n`,
        )
      ).text,
      /^250 /,
    )
    c.close()
    for (let i = 0; i < 100; i++) {
      const m = relay.messages.find((x) => x.includes(`Subject: ${subject}`))
      if (m) return m
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('the relay got nothing')
  }

  it('signs with d= the A-label and a selector under it', async () => {
    const message = await submit('dkim-out')
    const sig = message.match(/DKIM-Signature:(?:[^\r\n]|\r\n[ \t])+/i)?.[0] ?? ''
    assert.match(sig, new RegExp(`\\bd=${IDN.a}\\b`), sig)
    assertAscii(sig)
    assert.match(dkimName, new RegExp(`^[a-z0-9]+\\._domainkey\\.${IDN.a}$`))
  })

  it('the signature verifies at the receiving suite, with DKIM pass and an A-label d=', async () => {
    const message = await submit('dkim-roundtrip')
    const c = await SmtpClient.injected(bed.server, 'mx', PEER_IP)
    await c.ehlo()
    await c.cmd(`MAIL FROM:<anna@${IDN.a}>`)
    await c.cmd(`RCPT TO:<ben@${IDN.a}>`)
    assert.match((await c.data(message.replace(/^(?:[\s\S]*?\r\n)?(?=DKIM-Signature)/i, (m) => m))).text, /^250 /)
    c.close()
    const text = await ar('dkim-roundtrip')
    assert.match(text, /dkim=pass/, text)
    assert.match(text, new RegExp(`header\\.d=${IDN.a}`), text)
  })
})

describe('F: reports and policies the suite looks up for an IDN domain', () => {
  it('the onboard records name MTA-STS, TLS-RPT and DMARC by the A-label', async () => {
    const r = (await (await bed.operator.raw('GET', `/onboard/domains/${IDN.a}/records`)).json()) as {
      records: { id: string; name: string; value: string }[]
    }
    const names = r.records.map((x) => x.name)
    for (const prefix of ['_dmarc', '_mta-sts', '_smtp._tls', 'mta-sts'])
      assert.ok(names.includes(`${prefix}.${IDN.a}`), `${prefix}: ${names.join(', ')}`)
    assert.ok(r.records.every((x) => isAscii(x.value)))
  })

  it('the DMARC rua and TLS-RPT rua mailto addresses are ASCII', async () => {
    const r = (await (await bed.operator.raw('GET', `/onboard/domains/${IDN.a}/records`)).json()) as {
      records: { value: string }[]
    }
    const rua = r.records.filter((x) => /rua=/.test(x.value)).map((x) => x.value)
    assert.ok(rua.length >= 2)
    for (const v of rua) assert.match(v, /rua=mailto:postmaster@xn--bcher-kva\.example/)
  })
})

const unused = [mailOf, waitForSubject]
void unused
