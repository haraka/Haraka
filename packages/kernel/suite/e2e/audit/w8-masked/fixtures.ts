import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { bytesOf } from '../../../src/webmail/smime/mime.ts'
import { seal } from '../../../src/webmail/smime/message.ts'
import { DAY, makeCa, makeUser, OPENSSL, p12, type TestCa, type TestUser } from '../../../test/webmail/support/pki.ts'

/**
 * Everything the S/MIME audit imports or receives, as files: a test CA, a certificate and `.p12` for each account,
 * `.p12` files that must be refused, and messages with every verdict the reader banner has. Built once by the global
 * setup; the tests upload the `.eml` files through JMAP.
 */
export const P12_PASSWORD = 'p12-pass'
export const EXTERNAL = 'ext@example.net'
export const SECRET = 'The plan is to meet at noon'

const CRLF = '\r\n'

interface Mail {
  readonly from: string
  readonly to: string
  readonly subject: string
  readonly body: string
  readonly type?: string
}

function message(m: Mail): Uint8Array {
  return bytesOf(
    [
      `From: ${m.from}`,
      `To: ${m.to}`,
      `Subject: ${m.subject}`,
      'Date: Sun, 27 Dec 2026 12:00:00 +0000',
      `Message-ID: <${m.subject.replace(/\W+/g, '-').toLowerCase()}@fixtures.test>`,
      'MIME-Version: 1.0',
      `Content-Type: ${m.type ?? 'text/plain; charset=utf-8'}`,
      '',
      m.body,
    ].join(CRLF),
  )
}

const signerOf = (u: TestUser, ca: TestCa) => ({ cert: u.cert, chain: [ca.cert], key: u.key })

function openssl(args: readonly string[], input?: Uint8Array): Uint8Array {
  const r = spawnSync(OPENSSL, args, { input })
  if (r.status !== 0) throw new Error(`openssl ${args.join(' ')}: ${r.stderr}`)
  return new Uint8Array(r.stdout)
}

const write = (dir: string, name: string, data: string | Uint8Array): void => writeFileSync(path.join(dir, name), data)

/** A 1×1 PNG. */
export const DOT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

export interface SmimeFixtures {
  readonly users: readonly string[]
  readonly readers: readonly string[]
  readonly domain: string
}

export async function buildSmimeFiles(dir: string, f: SmimeFixtures): Promise<void> {
  mkdirSync(dir, { recursive: true })
  const ca = await makeCa()
  const other = await makeCa('Unknown Authority')
  write(dir, 'root.pem', ca.pem)
  write(dir, 'other-root.pem', other.pem)
  write(dir, 'not-a-certificate.txt', 'This is only text.\n')

  const people = new Map<string, TestUser>()
  for (const name of [...f.users, ...f.readers]) {
    const email = `${name}@${f.domain}`
    const user = await makeUser(ca, email)
    people.set(name, user)
    write(dir, `${name}.p12`, p12(user, [ca], P12_PASSWORD))
  }
  const rdr = people.get(f.readers[0] as string) as TestUser
  write(dir, 'rdr.cert.pem', rdr.certPem)
  const to = rdr.email

  // people outside the domain: trusted (carol), unknown authority (ext), expired, a stranger
  const carol = await makeUser(ca, 'carol@example.net')
  const ext = await makeUser(other, EXTERNAL)
  const expiredPerson = await makeUser(ca, 'old@example.net', {
    notBefore: Date.now() - 400 * DAY,
    notAfter: Date.now() - 2 * DAY,
  })
  const stranger = await makeUser(ca, 'stranger@example.net')
  write(dir, 'carol.cert.pem', carol.certPem)
  write(dir, 'expired.p12', p12(expiredPerson, [ca], P12_PASSWORD))
  write(dir, 'expired.cert.pem', expiredPerson.certPem)

  // .p12 files the webmail must refuse or read in full
  const work = mkdtempSync(path.join(tmpdir(), 'audit-p12-'))
  try {
    write(work, 'key.pem', carol.keyPem)
    write(work, 'cert.pem', carol.certPem)
    const base = ['pkcs12', '-export', '-passout', `pass:${P12_PASSWORD}`]
    write(
      dir,
      'legacy.p12',
      openssl([
        ...base,
        '-inkey',
        path.join(work, 'key.pem'),
        '-in',
        path.join(work, 'cert.pem'),
        '-certpbe',
        'PBE-SHA1-3DES',
        '-keypbe',
        'PBE-SHA1-3DES',
        '-macalg',
        'sha1',
      ]),
    )
    write(dir, 'no-key.p12', openssl([...base, '-nokeys', '-in', path.join(work, 'cert.pem')]))
    write(dir, 'no-cert.p12', openssl([...base, '-nocerts', '-inkey', path.join(work, 'key.pem')]))
    openssl([
      'req',
      '-x509',
      '-newkey',
      'ed25519',
      '-keyout',
      path.join(work, 'ed.key'),
      '-out',
      path.join(work, 'ed.pem'),
      '-nodes',
      '-subj',
      '/CN=ed@example.net',
      '-days',
      '30',
      '-addext',
      'subjectAltName=email:ed@example.net',
    ])
    write(dir, 'ed25519.p12', openssl([...base, '-inkey', path.join(work, 'ed.key'), '-in', path.join(work, 'ed.pem')]))

    // verdicts of the reader banner
    const fromCarol = (subject: string, body: string) =>
      message({ from: `Carol <carol@example.net>`, to, subject, body })
    write(dir, 'valid.eml', await seal(fromCarol('Fixture valid', 'A valid signature'), { sign: signerOf(carol, ca) }))
    write(
      dir,
      'mismatch.eml',
      await seal(
        message({ from: 'Mallory <mallory@example.net>', to, subject: 'Fixture mismatch', body: 'Not from carol' }),
        { sign: signerOf(carol, ca) },
      ),
    )
    write(
      dir,
      'untrusted.eml',
      await seal(
        message({ from: `Ext <${EXTERNAL}>`, to, subject: 'Fixture untrusted', body: 'From an unknown authority' }),
        { sign: signerOf(ext, other) },
      ),
    )
    write(
      dir,
      'ext-other.eml',
      await seal(
        message({
          from: 'Mallory <mallory@example.net>',
          to,
          subject: 'Fixture ext other',
          body: 'Same unknown certificate, another sender',
        }),
        { sign: signerOf(ext, other) },
      ),
    )
    write(
      dir,
      'expired.eml',
      await seal(
        message({ from: 'Old <old@example.net>', to, subject: 'Fixture expired', body: 'From an expired certificate' }),
        { sign: signerOf(expiredPerson, ca) },
      ),
    )
    const signed = Buffer.from(
      await seal(fromCarol('Fixture tampered', 'Original body text'), { sign: signerOf(carol, ca) }),
    )
    write(
      dir,
      'tampered.eml',
      Buffer.from(signed.toString('latin1').replace('Original body text', 'Altered  body text'), 'latin1'),
    )
    write(
      dir,
      'for-others.eml',
      await seal(fromCarol('Fixture for others', 'Sealed for a stranger'), { encryptTo: [stranger.cert] }),
    )
    write(
      dir,
      'for-me.eml',
      await seal(fromCarol('Fixture for me', SECRET), { sign: signerOf(carol, ca), encryptTo: [rdr.cert] }),
    )

    const alt = 'inner-boundary'
    const related = 'related-boundary'
    const withParts = Buffer.concat([
      Buffer.from(
        [
          `--${alt}`,
          `Content-Type: multipart/related; boundary="${related}"`,
          '',
          `--${related}`,
          'Content-Type: text/html; charset=utf-8',
          '',
          `<p>${SECRET}</p><img alt="inline dot" src="cid:dot@fixtures.test">`,
          `--${related}`,
          'Content-Type: image/png',
          'Content-ID: <dot@fixtures.test>',
          'Content-Transfer-Encoding: base64',
          'Content-Disposition: inline',
          '',
          DOT.toString('base64'),
          `--${related}--`,
          `--${alt}`,
          'Content-Type: text/plain; name="notes.txt"',
          'Content-Disposition: attachment; filename="notes.txt"',
          '',
          'Notes inside the envelope',
          `--${alt}--`,
          '',
        ].join(CRLF),
      ),
    ])
    write(
      dir,
      'with-parts.eml',
      await seal(
        message({
          from: 'Carol <carol@example.net>',
          to,
          subject: 'Fixture with parts',
          type: `multipart/mixed; boundary="${alt}"`,
          body: withParts.toString('latin1'),
        }),
        { encryptTo: [rdr.cert] },
      ),
    )

    // what OpenSSL writes: an opaque signature, and a cipher the webmail cannot read
    const inner = path.join(work, 'inner.txt')
    write(work, 'inner.txt', ['Content-Type: text/plain; charset=utf-8', '', 'Opaque content is shown', ''].join(CRLF))
    const headers = (subject: string) =>
      `From: Carol <carol@example.net>${CRLF}To: ${to}${CRLF}Subject: ${subject}${CRLF}Date: Sun, 27 Dec 2026 12:00:00 +0000${CRLF}Message-ID: <${subject.replace(/\W+/g, '-').toLowerCase()}@fixtures.test>${CRLF}`
    const crlf = (b: Uint8Array) => Buffer.from(Buffer.from(b).toString('latin1').replace(/\r?\n/g, CRLF), 'latin1')
    const opaque = openssl([
      'smime',
      '-sign',
      '-nodetach',
      '-in',
      inner,
      '-signer',
      path.join(work, 'cert.pem'),
      '-inkey',
      path.join(work, 'key.pem'),
      '-certfile',
      path.join(dir, 'root.pem'),
    ])
    write(dir, 'opaque.eml', Buffer.concat([Buffer.from(headers('Fixture opaque')), crlf(opaque)]))
    const des = openssl(['smime', '-encrypt', '-des3', '-in', inner, path.join(dir, 'rdr.cert.pem')])
    write(dir, 'des3.eml', Buffer.concat([Buffer.from(headers('Fixture des3')), crlf(des)]))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
