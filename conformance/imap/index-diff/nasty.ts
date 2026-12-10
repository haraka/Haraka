/** mulberry32: a small seeded PRNG, so a generated corpus is reproducible from its seed */
export function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

/** UTF-8 bytes as latin1 characters: the corpus is written to the wire as latin1 */
const u8 = (s: string) => Buffer.from(s, 'utf8').toString('latin1')

export const ADDRESSES = [
  u8('Ünïcödé UTF-8 <u8@example.org>'),
  'a@example.org',
  '"Quoted \\"Name\\"" <q@example.org>',
  'Plain Name <p@example.org>',
  'c@example.org (Comment Name)',
  '=?utf-8?q?J=C3=B6rg?= <j@example.org>',
  'undisclosed-recipients:;',
  'group: g1@example.org, g2@example.org;',
  'bare',
  '<@route.example,@r2.example:r@example.org>',
  'broken <x@',
  '"a b"@example.org',
  'a@[192.0.2.1]',
  '@example.org',
  '<>',
  'x y z',
  'John (middle) Doe <jd@example.org>',
  'a@b.example.',
  '<a@example.org> trailing',
  'Ünïcödé <u@example.org>',
  'a . b @ example . org',
  'g: nested: a@b;;',
  ', , a@example.org',
]

const SUBJECTS = [
  'Re: [list] Fwd: hello (fwd)',
  '=?utf-8?b?w6TDtsO8?= mixed\r\n folded',
  '  spaced\t\tout  ',
  '[fwd: inner]',
  'Ünïcödé latin1',
  u8('Ünïcödé UTF-8 ✓'),
  '',
]

const CHARSETS = ['us-ascii', 'utf-8', 'UTF-8', 'iso-8859-1', '"windows-1252"', 'x-unknown']
const ENCODINGS = ['7bit', '8bit', 'base64', 'quoted-printable', 'BASE64', 'Quoted-Printable', 'binary', 'x-uuencode']

type Rand = () => number

const pick = <T>(r: Rand, items: readonly T[]): T => items[Math.floor(r() * items.length)] as T

function body(r: Rand, encoding: string): string {
  const lines: string[] = []
  const n = Math.floor(r() * 6)
  for (let i = 0; i < n; i++) {
    const kind = r()
    if (kind < 0.1) lines.push('')
    else if (kind < 0.2) lines.push('=E4=F6 soft=\r\nbreak =3D end=')
    else if (kind < 0.3) lines.push('d2l0aCBiYXNlNjQ=')
    else if (kind < 0.35) lines.push('x'.repeat(70_000))
    else if (kind < 0.45) lines.push('--not-a-boundary')
    else if (kind < 0.5) lines.push('bare LF line\nanother')
    else if (kind < 0.6) lines.push('<p>html &amp; <b>bold</b></p>')
    else lines.push(`line ${i} ${encoding} ünï`)
  }
  return lines.map((l) => `${l}\r\n`).join('')
}

function contentHeaders(r: Rand, type: string): string {
  let h = ''
  if (r() < 0.2) h += `Content-ID: <id${Math.floor(r() * 1000)}@example.org>\r\n`
  if (r() < 0.2) h += 'Content-Description: a description\r\n'
  if (r() < 0.2)
    h += `Content-Disposition: ${pick(r, ['inline', 'attachment', 'ATTACHMENT; filename="r\\"q.txt"', "attachment; filename*0*=utf-8''%C3%A4; filename*1=b.txt", 'attachment; size=3 (c)'])}\r\n`
  if (r() < 0.15) h += `Content-Language: ${pick(r, ['en', 'en, de', 'en (comment)'])}\r\n`
  if (r() < 0.1) h += 'Content-Location: http://example.org/x\r\n'
  if (r() < 0.1) h += 'Content-MD5: Q2hlY2sgSW50ZWdyaXR5IQ==\r\n'
  if (r() < 0.1) h += 'junk header line\r\n'
  if (r() < 0.1) h += `Content-Type: text/x-duplicate\r\n`
  return type ? `Content-Type: ${type}\r\n${h}` : h
}

function leafType(r: Rand): string {
  return pick(r, [
    `text/plain; charset=${pick(r, CHARSETS)}`,
    'text/plain',
    'TEXT/HTML; Charset="UTF-8"',
    'text/plain; format=flowed; charset; x="a\\"b"',
    'application/octet-stream; name="=?utf-8?q?n=C3=A4me?="',
    "application/pdf; name*=utf-8''%E2%82%AC.pdf",
    'image/png; name=a.png',
    'text',
    ';charset=x',
    'text/plain; charset="unterminated',
    '',
  ])
}

function part(r: Rand, depth: number, boundaries: string[]): string {
  const roll = r()
  if (depth < 4 && roll < 0.3) return multipart(r, depth, boundaries)
  if (depth < 4 && roll < 0.42) {
    const enc = r() < 0.15 ? 'Content-Transfer-Encoding: base64\r\n' : ''
    return `${contentHeaders(r, pick(r, ['message/rfc822', 'MESSAGE/RFC822', 'message/global']))}${enc}\r\n${message(r, depth + 1, boundaries)}`
  }
  const encoding = pick(r, ENCODINGS)
  const cte = r() < 0.7 ? `Content-Transfer-Encoding: ${encoding}\r\n` : ''
  return `${contentHeaders(r, leafType(r))}${cte}${r() < 0.05 ? '' : '\r\n'}${body(r, encoding)}`
}

function multipart(r: Rand, depth: number, boundaries: string[]): string {
  // boundaries that prefix an outer one, need quoting, or end in spaces
  const b = pick(r, [
    `b${depth}${Math.floor(r() * 100)}`,
    `${boundaries.at(-1) ?? 'outer'}x`,
    'with space',
    '=_quoted?=',
    'simple',
  ])
  const subtype = pick(r, ['mixed', 'alternative', 'related', 'digest', 'MIXED', 'signed'])
  const quoted = /[ =?]/.test(b) || r() < 0.5 ? `"${b}"` : b
  const param = r() < 0.05 ? '' : `; boundary=${quoted}`
  let out = `${contentHeaders(r, `multipart/${subtype}${param}`)}\r\n`
  if (r() < 0.4) out += 'preamble text\r\n'
  const n = r() < 0.05 ? 0 : 1 + Math.floor(r() * 3)
  for (let i = 0; i < n; i++) {
    out += `--${b}${pick(r, ['', '', '  ', '\t', 'junk'])}\r\n`
    out +=
      subtype === 'digest' && r() < 0.5
        ? `\r\n${message(r, depth + 1, [...boundaries, b])}`
        : part(r, depth + 1, [...boundaries, b])
  }
  if (r() < 0.85) out += `--${b}--${r() < 0.2 ? ' ' : ''}\r\n`
  if (r() < 0.3) out += 'epilogue\r\n'
  return out
}

function message(r: Rand, depth: number, boundaries: string[]): string {
  let h = ''
  for (const name of ['From', 'Sender', 'Reply-To', 'To', 'Cc', 'Bcc']) {
    if (r() < 0.5) h += `${name}: ${pick(r, ADDRESSES)}${r() < 0.2 ? `, ${pick(r, ADDRESSES)}` : ''}\r\n`
  }
  if (r() < 0.8) h += `Subject: ${pick(r, SUBJECTS)}\r\n`
  if (r() < 0.1) h += `Subject: second ${pick(r, SUBJECTS)}\r\n`
  if (r() < 0.8)
    h += `Date: ${pick(r, ['Thu, 15 Feb 2007 01:02:03 +0200', '  1 Jan 24 00:00 EST  ', 'garbage', ''])}\r\n`
  if (r() < 0.6) h += `Message-ID: ${pick(r, ['<m@example.org>', ' (c) <m2@example.org> (d)', 'no-brackets', ''])}\r\n`
  if (r() < 0.3) h += `In-Reply-To: ${pick(r, ['<p@example.org>', 'foo <a@b> <c@d>', '\r\n  <folded@x>'])}\r\n`
  if (r() < 0.3) h += 'References: <r1@x> <r2@x>\r\n'
  if (r() < 0.5) h += 'MIME-Version: 1.0\r\n'
  return h + part(r, depth, boundaries)
}

/** Generated broken and unusual MIME: deterministic for a seed. */
export function nastyCorpus(count: number, seed: number): string[] {
  const r = prng(seed)
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    let m = message(r, 0, [])
    // truncate some messages anywhere
    if (r() < 0.1) m = m.slice(0, Math.floor(r() * m.length))
    out.push(m.endsWith('\r\n') ? m : `${m}\r\n`)
  }
  return out
}
