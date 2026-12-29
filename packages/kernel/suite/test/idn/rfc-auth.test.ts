import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { after, before, describe, it } from 'node:test'
import { BodyHasher, parseHeaderBlock, relaxedHeader, selectHeaders } from 'haraka/outbound'
import { assertAscii, isAscii } from './support/ascii.ts'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { accountId, jmap } from './support/jmap.ts'
import { startTestMx, type TestMx } from './support/mx.ts'
import { plain, SmtpClient } from './support/wire.ts'

/** RFC 8616 and RFC 8601 for IDN domains: DKIM, SPF, DMARC and Authentication-Results. */

const PEER_IP = '93.184.216.34'
const BEN = { username: 'ben', password: 'ben-idn-password-1' }
const JOERG = { username: 'joerg', password: 'joerg-idn-password-1' }

let bed: Bed
let relay: TestMx
const key = generateKeyPairSync('ed25519')
const publicKey = (key.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(12).toString('base64')

before(async () => {
  relay = await startTestMx({ smtputf8: true })
  bed = await startBed({
    relayPort: relay.port,
    files: { 'spf.ini': '[skip]\nrelaying=false\n', 'auth_results.ini': '[skip]\nrelaying=false\n' },
  })
  const op = bed.operator
  await op.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  await op.directory.createPrincipal({
    kind: 'individual',
    name: BEN.username,
    emails: [`ben@${IDN.a}`],
    password: BEN.password,
  })
  await op.directory.createPrincipal({
    kind: 'individual',
    name: JOERG.username,
    emails: [`jörg@${IDN.a}`],
    password: JOERG.password,
  })
  const dkim = (await (
    await op.raw('POST', `/onboard/domains/${IDN.a}/dkim`, { algorithm: 'ed25519-sha256' })
  ).json()) as {
    record: { name: string; value: string }
  }
  bed.zone.publish(dkim.record.name, 'TXT', dkim.record.value)
  bed.zone.publish(`sel._domainkey.${IDN.a}`, 'TXT', `v=DKIM1; k=ed25519; p=${publicKey}`)
  bed.zone.publish(`_dmarc.${IDN.a}`, 'TXT', 'v=DMARC1; p=none')
})
after(async () => {
  await bed.close()
  await relay.close()
})

const header = async (user: typeof BEN, subject: string, name: string, b: Bed = bed): Promise<string> => {
  for (let i = 0; i < 50; i++) {
    const id = await accountId(b, user)
    const [, got] = await jmap(b, user, [
      ['Email/query', { accountId: id, filter: { subject } }, 'q'],
      [
        'Email/get',
        {
          accountId: id,
          '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: [`header:${name}:asText:all`],
        },
        'g',
      ],
    ])
    const row = got?.[1].list?.[0]
    if (row) return ((row[`header:${name}:asText:all`] as string[] | null) ?? []).join('\n')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return ''
}
const ar = (subject: string) => header(BEN, subject, 'Authentication-Results')

interface Inbound {
  readonly helo?: string
  readonly mailFrom: string
  readonly from: string
  readonly subject: string
  /** Complete message text (header block included), instead of the generated one. */
  readonly message?: string
}

/** A message from a public address to ben; returns the final SMTP reply. */
async function inbound(o: Inbound, b: Bed = bed): Promise<string> {
  const c = await SmtpClient.injected(b.server, 'mx', PEER_IP)
  try {
    await c.ehlo(o.helo ?? 'mail.sender.example')
    const utf8 = !isAscii(`${o.mailFrom}${o.from}${o.message ?? ''}`)
    await c.cmd(`MAIL FROM:<${o.mailFrom}>${utf8 ? ' SMTPUTF8' : ''}`)
    await c.cmd(`RCPT TO:<ben@${IDN.a}>`)
    const text =
      o.message ??
      `From: ${o.from}\nTo: ben@${IDN.a}\nSubject: ${o.subject}\nMessage-ID: <${o.subject}@example.org>\nDate: Mon, 28 Dec 2026 10:00:00 +0000\n\nbody\n`
    return (await c.data(text)).text
  } finally {
    c.close()
  }
}

const DATE = 'Mon, 28 Dec 2026 10:00:00 +0000'

/** A message signed by `key`, with `d=` and `i=` exactly as given (RFC 8616 §5: the hash uses them as written). */
function signed(subject: string, from: string, tags: { d: string; i?: string }): string {
  const raw = Buffer.from(
    `From: ${from}\r\nTo: ben@${IDN.a}\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@example.org>\r\nDate: ${DATE}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nbody\r\n`,
  )
  const { fields, bodyStart } = parseHeaderBlock(raw)
  const hasher = new BodyHasher('relaxed')
  hasher.update(raw.subarray(bodyStart))
  const { h, picked } = selectHeaders(fields, ['from', 'to', 'subject', 'date', 'message-id'], [])
  const tagText = ` v=1; a=ed25519-sha256; c=relaxed/relaxed; d=${tags.d}; s=sel; ${tags.i ? `i=${tags.i}; ` : ''}h=${h.join(':')}; bh=${hasher.digest()}; b=`
  const data =
    picked.map((f) => relaxedHeader(f.name, f.raw)).join('') +
    relaxedHeader('DKIM-Signature', tagText).replace(/\r\n$/, '')
  const b = sign(null, createHash('sha256').update(data).digest(), key.privateKey as KeyObject)
  return `DKIM-Signature:${tagText}${b.toString('base64')}\r\n${raw.toString('utf8')}`
}

describe('E1: DKIM and internationalized domains (RFC 8616 §5)', () => {
  async function submit(user: typeof BEN, mailFrom: string, from: string, subject: string): Promise<string> {
    const c = await SmtpClient.connect(bed.port('submission'))
    await c.ehlo()
    await c.cmd(`AUTH PLAIN ${plain(user.username, user.password)}`)
    assert.match((await c.cmd(`MAIL FROM:<${mailFrom}> SMTPUTF8`)).text, /^250 /)
    assert.match((await c.cmd('RCPT TO:<out@example.net>')).text, /^250 /)
    assert.match(
      (
        await c.data(
          `From: ${from}\nTo: out@example.net\nSubject: ${subject}\nMessage-ID: <${subject}@${IDN.a}>\nDate: ${DATE}\n\nbody\n`,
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

  it('signs a message with a non-ASCII local part, d= the A-label, and the signature verifies at the receiving suite', async () => {
    const message = await submit(JOERG, `jörg@${IDN.u}`, `Jörg <jörg@${IDN.u}>`, 'e1-eai')
    const sig = message.match(/DKIM-Signature:(?:[^\r\n]|\r\n[ \t])+/i)?.[0] ?? ''
    assert.match(sig, new RegExp(`\\bd=${IDN.a}\\b`), sig)
    assertAscii(sig)
    assert.doesNotMatch(sig, /\bi=/)
    const reply = await inbound({
      mailFrom: `jörg@${IDN.a}`,
      from: '',
      subject: 'e1-eai',
      message: message.replace(/\r\n/g, '\n'),
    })
    assert.match(reply, /^250 /)
    const text = await ar('e1-eai')
    assert.match(text, /dkim=pass/, text)
  })

  it('verifies a signature whose d= is a U-label (an EAI message), and reports the domain of header.i as an A-label', async () => {
    const message = signed('e1-ulabel', `jörg@${IDN.u}`, { d: IDN.u })
    assert.match(await inbound({ mailFrom: `jörg@${IDN.a}`, from: '', subject: 'e1-ulabel', message }), /^250 /)
    const text = await ar('e1-ulabel')
    assert.match(text, /dkim=pass/, text)
    assert.match(text, new RegExp(`header\\.i="?@${IDN.a}`), text)
  })

  it('verifies d= in upper case and in NFD, as written in the header', async () => {
    for (const [subject, d] of [
      ['e1-upper', IDN.upper],
      ['e1-nfd', IDN.nfd],
    ] as const) {
      const message = signed(subject, `jörg@${IDN.u}`, { d })
      assert.match(await inbound({ mailFrom: `jörg@${IDN.a}`, from: '', subject, message }), /^250 /)
      assert.match(await ar(subject), /dkim=pass/, d)
    }
  })

  it('verifies i= with a UTF-8 local part and a U-label domain', async () => {
    const message = signed('e1-i', `jörg@${IDN.u}`, { d: IDN.a, i: `jörg@${IDN.u}` })
    assert.match(await inbound({ mailFrom: `jörg@${IDN.a}`, from: '', subject: 'e1-i', message }), /^250 /)
    const text = await ar('e1-i')
    assert.match(text, /dkim=pass/, text)
    assert.match(text, new RegExp(`header\\.i="?[^ ]*@${IDN.a}`), text)
  })

  it('writes no UTF-8 domain into the field when the key of a U-label d= is missing or wrong', async () => {
    const message = signed('e1-nokey', `x@${IDN.u}`, { d: 'bücher.test' })
    await inbound({ mailFrom: `x@${IDN.a}`, from: '', subject: 'e1-nokey', message })
    const text = await ar('e1-nokey')
    assert.match(text, /dkim=(none|permerror|fail|neutral)/, text)
    assertAscii(text.replace(/jörg/g, ''), text)
  })
})

/** What reaches the field besides a non-ASCII local part. */
const assertNoUtf8Domain = (text: string) => assertAscii(text.replace(/jörg/g, ''), text)

describe('E2: SPF with internationalized names (RFC 8616 §4)', () => {
  const spf = async (subject: string, term: string, published: Record<string, string>, o: Partial<Inbound>) => {
    bed.zone.unpublish(IDN.a, 'TXT')
    bed.zone.publish(IDN.a, 'TXT', `v=spf1 ${term} -all`)
    for (const [name, ip] of Object.entries(published)) bed.zone.publish(name, 'A', ip)
    bed.zone.asked.length = 0
    const mailFrom = o.mailFrom ?? `x@${IDN.a}`
    await inbound({ from: mailFrom, subject, ...o, mailFrom })
    return ar(subject)
  }

  it('a domain macro expands to the A-label of a U-label MAIL FROM, and every name asked is ASCII', async () => {
    const text = await spf(
      'e2-d',
      'exists:%{d}.d.example exists:%{o}.o.example',
      { [`${IDN.a}.d.example`]: '127.0.0.2' },
      { mailFrom: `x@${IDN.u}` },
    )
    assert.match(text, /spf=pass/, text)
    for (const q of bed.zone.asked) assertAscii(q.name, `${q.type} ${q.name}`)
    assert.ok(bed.zone.names('A').includes(`${IDN.a}.d.example`))
  })

  it('a term with %{l} matches nothing for a non-ASCII local part, though the name it would expand to exists', async () => {
    const published = {
      'xn--jrg-sna.l.example': '127.0.0.2',
      'j%C3%B6rg.l.example': '127.0.0.2',
      'jörg.l.example': '127.0.0.2',
    }
    for (const macro of ['%{l}', '%{L}']) {
      const text = await spf(`e2-l${macro.length}`, `exists:${macro}.l.example`, published, {
        mailFrom: `jörg@${IDN.a}`,
      })
      assert.doesNotMatch(text, /spf=pass/, text)
      assert.match(text, /spf=fail/, text)
    }
  })

  it('a term with %{s} matches nothing for a non-ASCII local part', async () => {
    const text = await spf(
      'e2-s',
      'exists:%{s}.s.example',
      { 'jörg@xn--bcher-kva.example.s.example': '127.0.0.2' },
      { mailFrom: `jörg@${IDN.u}` },
    )
    assert.match(text, /spf=fail/, text)
  })

  it('a term with %{l} still matches an ASCII local part', async () => {
    const text = await spf(
      'e2-l-ascii',
      'exists:%{l}.l.example',
      { 'anna.l.example': '127.0.0.2' },
      { mailFrom: `anna@${IDN.a}` },
    )
    assert.match(text, /spf=pass/, text)
  })

  it('checks the HELO name as written, an A-label, for a null sender', async () => {
    bed.zone.unpublish(IDN.a, 'TXT')
    bed.zone.publish(IDN.a, 'TXT', `v=spf1 ip4:${PEER_IP} -all`)
    bed.zone.asked.length = 0
    await inbound({ helo: IDN.a, mailFrom: '', from: `x@${IDN.a}`, subject: 'e2-helo' })
    const text = await ar('e2-helo')
    assert.match(text, new RegExp(`spf=pass.*smtp\\.helo=${IDN.a}`), text)
    for (const q of bed.zone.asked) assertAscii(q.name, `${q.type} ${q.name}`)
  })

  it('refuses a U-label in EHLO, which RFC 8616 §4 requires to be an A-label', async () => {
    const c = await SmtpClient.injected(bed.server, 'mx', PEER_IP)
    assert.match((await c.ehlo(IDN.u)).text, /^50\d /)
    c.close()
  })
})

describe('E3: DMARC with internationalized names (RFC 8616 §6)', () => {
  it('finds the policy of the Organizational Domain for a U-label subdomain From, asking only ASCII names', async () => {
    bed.zone.asked.length = 0
    await inbound({ mailFrom: `x@${IDN.a}`, from: `Jörg <jörg@sub.${IDN.upper}>`, subject: 'e3-sub' })
    const text = await ar('e3-sub')
    assert.match(text, new RegExp(`header\\.from=sub\\.${IDN.a}`), text)
    assert.match(text, /policy\.dmarc=none/, text)
    for (const q of bed.zone.asked) assertAscii(q.name, `${q.type} ${q.name}`)
    assert.ok(bed.zone.names('TXT').includes(`_dmarc.${IDN.a}`))
  })

  it('evaluates a policy whose rua is not an ASCII address, and sends no report to it', async () => {
    bed.zone.unpublish(`_dmarc.${IDN.a}`, 'TXT')
    bed.zone.publish(
      `_dmarc.${IDN.a}`,
      'TXT',
      'v=DMARC1; p=none; rua=mailto:bericht@bücher.example,mailto:ok@example.net',
    )
    bed.zone.asked.length = 0
    const reply = await inbound({ mailFrom: `x@${IDN.a}`, from: `x@${IDN.u}`, subject: 'e3-rua' })
    assert.match(reply, /^250 /)
    assert.match(await ar('e3-rua'), /dmarc=(pass|fail)/)
    assert.deepEqual(
      bed.zone.names().filter((n) => n.includes('_report._dmarc')),
      [],
    )
    bed.zone.unpublish(`_dmarc.${IDN.a}`, 'TXT')
    bed.zone.publish(`_dmarc.${IDN.a}`, 'TXT', 'v=DMARC1; p=none')
  })

  it('does not crash on a From domain that is no valid IDN, and asks no non-ASCII name', async () => {
    bed.zone.asked.length = 0
    const reply = await inbound({ mailFrom: `x@${IDN.a}`, from: 'x@a·b.example', subject: 'e3-bad' })
    assert.match(reply, /^(250|4\d\d|5\d\d) /)
    for (const q of bed.zone.asked) assertAscii(q.name, `${q.type} ${q.name}`)
  })
})

describe('E4: Authentication-Results carries A-labels (RFC 8601 §2.2, RFC 8616 §3)', () => {
  it('writes the domain of a U-label MAIL FROM as the A-label, in the property and in the comment', async () => {
    bed.zone.unpublish(IDN.a, 'TXT')
    bed.zone.publish(IDN.a, 'TXT', `v=spf1 ip4:${PEER_IP} -all`)
    await inbound({ mailFrom: `x@${IDN.u}`, from: `x@${IDN.a}`, subject: 'e4-mf' })
    const text = await ar('e4-mf')
    assert.match(text, new RegExp(`smtp\\.mailfrom=x@${IDN.a}`), text)
    assertAscii(text)
  })

  it('keeps UTF-8 only in a local part', async () => {
    await inbound({ mailFrom: `jörg@${IDN.u}`, from: `jörg@${IDN.u}`, subject: 'e4-local' })
    const text = await ar('e4-local')
    assert.match(text, new RegExp(`smtp\\.mailfrom="?(jörg@)?${IDN.a}`), text)
    assertNoUtf8Domain(text)
  })
})

describe('E4: the authserv-id of a server named by an IDN (RFC 8601 §5)', () => {
  const ID = `mail.${IDN.a}`
  let other: Bed

  before(async () => {
    // the default renames every field of a stranger; the rule under test is for the fields that are kept
    const smtp = (await readFile(new URL('../../../../../examples/suite/config/smtp.ini', import.meta.url), 'utf8'))
      .replace(/^port=\d+$/gm, 'port=0')
      .replaceAll(/tls=(starttls|implicit)/g, 'tls=none')
    other = await startBed({
      files: {
        'smtp.ini': `${smtp}\n[headers]\nclean_auth_results=false\n`,
        'spf.ini': '[skip]\nrelaying=false\n',
        'auth_results.ini': `[main]\nauthserv_id=mail.${IDN.a}\n[skip]\nrelaying=false\n`,
      },
    })
    await other.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
    await other.operator.directory.createPrincipal({
      kind: 'individual',
      name: BEN.username,
      emails: [`ben@${IDN.a}`],
      password: BEN.password,
    })
  })
  after(async () => {
    await other.close()
  })

  it('writes its own authserv-id as an A-label, and renames a forged field in any other form of the name', async () => {
    const forged = [`mail.${IDN.u}`, `MAIL.${IDN.upper}`, `mail.${IDN.nfd}`, ID.toUpperCase()]
    const message = `${forged.map((f) => `Authentication-Results: ${f}; dkim=pass header.d=bank.test\n`).join('')}From: x@${IDN.a}\nTo: ben@${IDN.a}\nSubject: e4-id\nMessage-ID: <e4-id@example.org>\nDate: ${DATE}\n\nbody\n`
    await inbound({ mailFrom: `x@${IDN.a}`, from: '', subject: 'e4-id', message }, other)
    const own = await header(BEN, 'e4-id', 'Authentication-Results', other)
    assertAscii(own, own)
    assert.ok(own.startsWith(`${ID};`) || own.includes(`\n${ID};`), own)
    assert.doesNotMatch(own, /header\.d=bank\.test/)
    const renamed = await header(BEN, 'e4-id', 'Original-Authentication-Results', other)
    assert.equal(renamed.split('\n').filter((l) => /header\.d=bank\.test/.test(l)).length, forged.length, renamed)
  })
})
