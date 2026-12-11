import type { SearchQuery } from 'haraka-suite/store'

/**
 * The substring corpus (08 §6.3): charsets, transfer encodings, encoded words (RFC 2047) split across words, folded
 * headers, HTML-only and multipart bodies. Message n gets UID n in a fresh mailbox.
 */
export const CORPUS: readonly string[] = [
  // 1: UTF-8 B-encoded subject, 8-bit-free UTF-8 quoted-printable body
  [
    'From: Anna <anna@example.de>',
    'To: team@example.com',
    'Subject: =?UTF-8?B?R3LDvMOfZSBhdXMgS8O2bG4=?=',
    'Message-ID: <c1@example.com>',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Wir sehen uns in der Stra=C3=9Fe am Dom.',
  ],
  // 2: ISO-8859-1 Q-encoded subject and body
  [
    'From: Claude <claude@example.fr>',
    'To: team@example.com',
    'Subject: =?ISO-8859-1?Q?Caf=E9_cr=E8me?=',
    'Message-ID: <c2@example.com>',
    'Content-Type: text/plain; charset=iso-8859-1',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Le caf=E9 est pr=EAt.',
  ],
  // 3: Japanese, base64 subject and body
  [
    'From: Kenji <kenji@example.jp>',
    'To: team@example.com',
    'Subject: =?UTF-8?B?5Lya6K2w44Gu6K2w5LqL6Yyy?=',
    'Message-ID: <c3@example.com>',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    '5pel5pys6Kqe44Gu44OG44Kt44K544OI44Gn44GZ',
  ],
  // 4: KOI8-R subject and body
  [
    'From: Ivan <ivan@example.ru>',
    'To: team@example.com',
    'Subject: =?KOI8-R?B?8NLJ18XU?=',
    'Message-ID: <c4@example.com>',
    'Content-Type: text/plain; charset=koi8-r',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '=F0=D2=C9=D7=C5=D4 =CD=C9=D2, =CB=C1=CB =C4=C5=CC=C1?',
  ],
  // 5: windows-1252 smart quotes and the euro sign
  [
    'From: Sam <sam@example.com>',
    'To: team@example.com',
    'Subject: Pricing',
    'Message-ID: <c5@example.com>',
    'Content-Type: text/plain; charset=windows-1252',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'He said =93quoted=94 for =80100',
  ],
  // 6: HTML only, entities and tags
  [
    'From: Billing <billing@example.com>',
    'To: anna@example.de',
    'Subject: Your invoice',
    'Message-ID: <c6@example.com>',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><head><style>p { color: red }</style></head><body><p>Invoice <b>#2026</b> &amp; receipt</p></body></html>',
  ],
  // 7: multipart/mixed with alternative text + html and a PDF attachment
  [
    'From: Reports <reports@example.com>',
    'To: anna@example.de',
    'Cc: Ivan <ivan@example.ru>',
    'Subject: Quarterly numbers',
    'Message-ID: <c7@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="outer"',
    '',
    '--outer',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'The quarterly summary is attached.',
    '--alt',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>The <i>quarterly</i> summary is attached.</p>',
    '--alt--',
    '--outer',
    'Content-Type: application/pdf; name="report.pdf"',
    'Content-Disposition: attachment; filename="report.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    'JVBERi0xLjQKc2VjcmV0IGJ5dGVz',
    '--outer--',
  ],
  // 8: encoded display name in From
  [
    'From: =?UTF-8?Q?J=C3=BCrgen_M=C3=BCller?= <jm@example.de>',
    'To: team@example.com',
    'Subject: Hallo',
    'Message-ID: <c8@example.com>',
    '',
    'Kurze Nachricht.',
  ],
  // 9: one word split over two encoded words, and a folded header
  [
    'From: Lena <lena@example.de>',
    'To: team@example.com,',
    ' Second Person <second@example.org>',
    'Subject: =?UTF-8?Q?Mehrteili?= =?UTF-8?Q?ger_Betreff_=C3=BC?=',
    'X-Project: a very long',
    ' folded value',
    'Message-ID: <c9@example.com>',
    '',
    'Plain body.',
  ],
].map((lines) => lines.join('\r\n'))

export const corpusMessage = (m: string): string => `${m}\r\n`

const text = (field: 'subject' | 'from' | 'to' | 'cc' | 'bcc' | 'body' | 'text', value: string): SearchQuery => ({
  key: 'text',
  field,
  value,
})

/** Each query and the UIDs it must return in a mailbox holding CORPUS in order. */
export const CORPUS_QUERIES: readonly (readonly [SearchQuery, readonly number[]])[] = [
  [text('subject', 'grüße'), [1]],
  [text('subject', 'KÖLN'), [1]],
  [text('body', 'straße'), [1]],
  [text('subject', 'café'), [2]],
  [text('body', 'CAFÉ EST'), [2]],
  [text('subject', '議事'), [3]],
  [text('body', '日本語'), [3]],
  [text('subject', 'привет'), [4]],
  [text('body', 'как дела'), [4]],
  [text('body', '“quoted”'), [5]],
  [text('body', '€100'), [5]],
  [text('body', '#2026'), [6]],
  [text('body', '& receipt'), [6]],
  [text('body', 'color'), []],
  [text('body', 'quarterly summary'), [7]],
  [text('cc', 'ivan@'), [7]],
  [text('text', 'ivan'), [4, 7]],
  [text('body', 'secret bytes'), []],
  [text('from', 'jürgen'), [8]],
  [text('from', 'MÜLLER'), [8]],
  [text('subject', 'mehrteiliger betreff ü'), [9]],
  [text('to', 'second person'), [9]],
  [{ key: 'header', name: 'X-Project', value: 'long folded' }, [9]],
  [{ key: 'header', name: 'X-Project', value: '' }, [9]],
  [text('text', 'example.de'), [1, 6, 7, 8, 9]],
  [text('body', 'a'), [1, 2, 5, 7, 8, 9]],
  [{ op: 'and', of: [text('text', 'anna'), { op: 'not', of: text('subject', 'invoice') }] }, [1, 7]],
  [{ op: 'or', of: [text('subject', 'café'), text('from', 'kenji')] }, [2, 3]],
]
