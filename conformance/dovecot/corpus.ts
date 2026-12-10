import fs from 'node:fs'
import path from 'node:path'

/** splits an mbox file into CRLF messages */
export function mbox(file: string): string[] {
  return fs
    .readFileSync(file, 'latin1')
    .split(/^From .*\n/m)
    .filter((m) => m.trim())
    .map((m) => m.replace(/\r?\n/g, '\r\n').replace(/(\r\n)*$/, '\r\n'))
}

/** messages that have caught parsers before: bare LF, 8-bit with encoded words, a long header, leading dots, a broken multipart */
export const edgeCases = [
  'From: Bare LF <bare@example.org>\r\nSubject: bare LF body\r\n\r\nline one\nline two\n\r\n',
  'From: =?utf-8?q?J=C3=B6rg?= <jorg@example.org>\r\nTo: undisclosed-recipients:;\r\nSubject: =?utf-8?b?w6TDtsO8?=\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n8bit body \xc3\xa4\xc3\xb6\r\n',
  `Subject: long header ${'x'.repeat(1200)}\r\nFrom: a@b\r\n\r\nbody\r\n`,
  'Subject: no from, no date\r\n\r\n.leading dot line\r\n..two dots\r\n',
  'Content-Type: multipart/mixed; boundary=zz\r\nSubject: unterminated multipart\r\n\r\n--zz\r\nContent-Type: text/plain\r\n\r\npart one\r\n--zz\r\nContent-Type: text/html\r\n\r\n<b>two</b>\r\n',
]

/** every .mbox in `dirs` (e.g. imaptest's src/tests), the given mbox files, then the edge cases */
export function loadCorpus(dirs: string[], files: string[]): string[] {
  const corpus: string[] = []
  for (const dir of dirs) {
    for (const f of fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.mbox'))
      .sort())
      corpus.push(...mbox(path.join(dir, f)))
  }
  for (const f of files) corpus.push(...mbox(f))
  return [...corpus, ...edgeCases]
}
