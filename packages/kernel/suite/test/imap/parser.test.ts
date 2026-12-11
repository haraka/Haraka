import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { Command, ParseError, ParserState } from '../../src/imap/ast.ts'
import { createParser, decodeMutf7, encodeMutf7 } from '../../src/imap/parser/index.ts'
import { toJson } from './support/json.ts'
import { frames, isError, parseText, state } from './support/parse.ts'

const ok = (text: string, s: Partial<ParserState> = {}, caps?: readonly string[]): Command => {
  const r = parseText(text, s, caps ? { capabilities: caps } : {})
  assert.ok(!isError(r), `${text}: ${(r as ParseError).reason}`)
  return r
}
const bad = (text: string, reason: RegExp, s: Partial<ParserState> = {}, caps?: readonly string[]): ParseError => {
  const r = parseText(text, s, caps ? { capabilities: caps } : {})
  assert.ok(isError(r), `${text} parsed: ${JSON.stringify(toJson(r))}`)
  assert.match(r.reason, reason, text)
  return r
}
const pick = (c: Command, ...keys: string[]) =>
  Object.fromEntries(keys.map((k) => [k, toJson((c as unknown as Record<string, unknown>)[k])]))

describe('parser: tags, verbs, states', () => {
  test('tag errors keep a null tag', () => {
    assert.equal(bad('* NOOP', /Invalid tag/).tag, null)
    assert.equal(bad('', /Empty command/).tag, null)
    assert.equal(bad('a+ NOOP', /Invalid tag/).tag, null)
    assert.equal(bad('a', /Missing argument/).tag, 'a')
    assert.equal(bad('a  NOOP', /Expected an atom/).tag, 'a')
  })

  test('unknown verbs become X-UNKNOWN with their raw arguments', () => {
    const c = ok('a XFOO bar {3}\r\nbaz qux')
    assert.deepEqual(pick(c, 'name', 'verb', 'args'), {
      name: 'X-UNKNOWN',
      verb: 'XFOO',
      args: [{ bytes: 'bar {3}' }, { bytes: 'baz' }, { bytes: ' qux' }],
    })
    assert.deepEqual(pick(ok('a XBAR'), 'args'), { args: [] })
    bad('a UID XFOO 1', /Unknown UID command/)
    bad('a UID NOOP', /not a command/)
  })

  test('commands are checked against the session state', () => {
    bad('a LOGIN u p', /not allowed in selected state/, { state: 'selected' })
    bad('a FETCH 1 FLAGS', /not allowed in authenticated state/, { state: 'authenticated' })
    bad('a NOOP', /not allowed in logout/, { state: 'logout' })
    ok('a NOOP', { state: 'not-authenticated' })
  })

  test('UIDONLY refuses sequence-number forms with UIDREQUIRED (RFC 9586)', () => {
    assert.deepEqual(bad('a FETCH 1 FLAGS', /needs UID/, { uidOnly: true }).code, { code: 'UIDREQUIRED' })
    assert.deepEqual(bad('a UID SEARCH 1:5', /sequence numbers/, { uidOnly: true }).code, { code: 'UIDREQUIRED' })
    ok('a UID FETCH 1 FLAGS', { uidOnly: true })
  })

  test('extra arguments and missing ones', () => {
    bad('a NOOP x', /extra arguments/)
    bad('a SELECT', /Missing argument/)
    bad('a SELECT INBOX x', /Expected "\("/)
    bad('a RENAME a', /Missing argument/)
  })

  test('module vocabulary needs its capability', () => {
    const caps = ['IMAP4rev2']
    assert.equal(ok('a ID NIL', {}, caps).name, 'X-UNKNOWN')
    bad('a FETCH 1 MODSEQ', /Unknown FETCH attribute MODSEQ/, {}, caps)
    bad('a SEARCH MODSEQ 5', /Unknown search key MODSEQ/, {}, caps)
    bad('a STATUS x (HIGHESTMODSEQ)', /Unknown STATUS item/, {}, caps)
    bad('a FETCH 1 PREVIEW', /Unknown FETCH attribute PREVIEW/, {}, caps)
    bad('a SEARCH RETURN (PARTIAL 1:5) ALL', /Unknown search return option/, {}, caps)
    bad('a APPEND x (\\Seen) UTF8 (~{1}\r\nx)', /Unknown APPEND data UTF8/, {}, caps)
    bad('a CREATE x (USE (\\Drafts))', /Unknown CREATE parameter/, {}, caps)
    assert.equal(ok('a THREAD REFERENCES UTF-8 ALL', {}, ['THREAD=REFERENCES']).name, 'THREAD')
    assert.equal(ok('a GETMETADATA "" /shared/x', { state: 'authenticated' }, ['METADATA-SERVER']).name, 'GETMETADATA')
    bad('a SORT (DISPLAYFROM) UTF-8 ALL', /Unknown sort key/, {}, ['SORT'])
    bad('a SORT RETURN (MIN) (DATE) UTF-8 ALL', /needs ESORT/, {}, ['SORT'])
  })
})

describe('parser: strings and values', () => {
  test('quoted strings: escapes, UTF-8, invalid characters', () => {
    assert.deepEqual(pick(ok('a LOGIN "fr\\"ed" "p\\\\w"', { state: 'not-authenticated' }), 'username', 'password'), {
      username: 'fr"ed',
      password: 'p\\w',
    })
    assert.equal((ok('a LOGIN "jörg" x', { state: 'not-authenticated' }) as { username: string }).username, 'jörg')
    bad('a LOGIN "a\\b" x', /Invalid escape/, { state: 'not-authenticated' })
    bad('a LOGIN "abc', /Unterminated/, { state: 'not-authenticated' })
    bad('a LOGIN "a\rb" x', /Invalid character/, { state: 'not-authenticated' })
    const r = parseText(Buffer.from('a LOGIN "\xff" x\r\n', 'latin1'), { state: 'not-authenticated' })
    assert.match((r as ParseError).reason, /Invalid UTF-8/)
  })

  test('literals: NUL, 8-bit passwords, literal8 only where allowed, markers that do not end the piece', () => {
    const [frame] = frames(Buffer.from('a LOGIN {1}\r\n\xe9 x\r\n', 'latin1'))
    const parser = createParser()
    const r = parser.parse(frame as never, state({ state: 'not-authenticated' })) as { username: string }
    assert.equal(r.username, 'é')
    bad('a LOGIN {1}\r\n\0 x', /NUL in literal/, { state: 'not-authenticated' })
    bad('a LOGIN ~{1}\r\nx x', /literal8 not allowed/, { state: 'not-authenticated' })
    const p = createParser()
    const stray = p.parse(
      { lines: [Buffer.from('a LOGIN {1}x y')], literals: [] },
      state({ state: 'not-authenticated' }),
    )
    assert.match((stray as ParseError).reason, /Invalid literal/)
    const streamed = p.parse(
      {
        lines: [Buffer.from('a LOGIN {9}'), Buffer.from(' x')],
        literals: [{ kind: 'streamed', size: 9, binary: false, stream: new ReadableStream() }],
      },
      state({ state: 'not-authenticated' }),
    )
    assert.match((streamed as ParseError).reason, /too large/)
  })

  test('numbers: ranges and non-zero', () => {
    bad('a FETCH 0 FLAGS', /non-zero/)
    bad('a FETCH 01 FLAGS', /non-zero/)
    bad('a FETCH 4294967296 FLAGS', /out of range/)
    bad('a SEARCH LARGER 99999999999999999999', /out of range/)
    bad('a SEARCH LARGER x', /Expected a number/)
    bad('a SEARCH MODSEQ 9223372036854775808', /Invalid mod-sequence/)
    bad('a SEARCH MODSEQ 99999999999999999999', /Invalid mod-sequence/)
    bad('a FETCH 1:5 (FLAGS) (CHANGEDSINCE 0)', /Invalid mod-sequence/)
    bad('a FETCH 1 BODY[]<1.0>', /non-zero/)
    bad('a FETCH 1 BODY[]<1.01>', /non-zero/)
    assert.deepEqual(pick(ok('a SEARCH MODSEQ 0'), 'keys'), { keys: { key: 'MODSEQ', modseq: { bigint: '0' } } })
  })

  test('sequence sets: $, *, limits', () => {
    assert.deepEqual(pick(ok('a FETCH *:4,2 FLAGS'), 'set'), {
      set: {
        type: 'set',
        ranges: [
          ['*', 4],
          [2, 2],
        ],
      },
    })
    const p = createParser({ limits: { maxSequenceRanges: 2 } })
    const [frame] = frames('a FETCH 1,2,3 FLAGS\r\n')
    assert.match((p.parse(frame as never, state()) as ParseError).reason, /Too many sequence ranges/)
    bad('a SELECT x (QRESYNC (1 2 $))', /\$ not allowed/, { state: 'authenticated' })
  })

  test('flags: system flags in RFC spelling, keywords as sent', () => {
    assert.deepEqual(pick(ok('a STORE 1 +FLAGS (\\seen \\DRAFT $Junk)'), 'flags'), {
      flags: ['\\Seen', '\\Draft', '$Junk'],
    })
    bad('a STORE 1 +FLAGS (\\Xyz)', /Invalid system flag \\Xyz/)
    bad('a STORE 1 +FLAGS \\Recent', /Invalid system flag/)
    bad('a APPEND x (\\Seen \\Foo) {1}\r\nz', /Invalid system flag/)
    assert.deepEqual(pick(ok('a SEARCH KEYWORD $Junk', {}), 'name'), { name: 'SEARCH' })
    assert.deepEqual(pick(ok('a STORE 1 -FLAGS.SILENT \\Deleted foo'), 'op', 'silent', 'flags'), {
      op: '-',
      silent: true,
      flags: ['\\Deleted', 'foo'],
    })
    assert.deepEqual(pick(ok('a STORE 1 FLAGS ()'), 'op', 'flags'), { op: '', flags: [] })
    bad('a STORE 1 +FLAGZ (x)', /Expected FLAGS/)
    bad('a SEARCH KEYWORD \\Seen', /Expected a keyword/)
  })

  test('dates and date-times', () => {
    assert.deepEqual(pick(ok('a SEARCH SINCE "1-feb-1994"'), 'keys'), { keys: { key: 'SINCE', date: '1994-02-01' } })
    bad('a SEARCH SINCE 30-Feb-1994', /Invalid date/)
    bad('a SEARCH SINCE 3-Foo-1994', /Invalid date/)
    bad('a SEARCH SINCE 1994-02-01', /Invalid date/)
    const c = ok('a APPEND x " 7-Feb-1994 22:43:04 -0800" {1}\r\nx', { state: 'authenticated' }) as Extract<
      Command,
      { name: 'APPEND' }
    >
    assert.equal(c.messages[0]?.internalDate, '1994-02-07T22:43:04-08:00')
    const append = (text: string) =>
      (ok(text, { state: 'authenticated' }) as Extract<Command, { name: 'APPEND' }>).messages[0]?.internalDate
    assert.equal(append('a APPEND x "07-Feb-1994 22:43:04 -0800" {1}\r\nx'), '1994-02-07T22:43:04-08:00')
    // RFC 9051 date-day-fixed is `SP DIGIT` / `2DIGIT`, but clients send a one-digit day bare (and a SEARCH date padded)
    assert.equal(append('a APPEND x "7-Feb-1994 22:43:04 -0800" {1}\r\nx'), '1994-02-07T22:43:04-08:00')
    assert.deepEqual(pick(ok('a SEARCH SINCE " 7-feb-1994"'), 'keys'), { keys: { key: 'SINCE', date: '1994-02-07' } })
    assert.deepEqual(pick(ok('a SEARCH SINCE 7-feb-1994'), 'keys'), { keys: { key: 'SINCE', date: '1994-02-07' } })
    bad('a APPEND x "07-Feb-1994 24:43:04 -0800" {1}\r\nx', /Invalid date-time/, { state: 'authenticated' })
    bad('a APPEND x "07-Feb-1994 2:43:04 -0800" {1}\r\nx', /Invalid date-time/, { state: 'authenticated' })
    bad('a APPEND x "  7-Feb-1994 22:43:04 -0800" {1}\r\nx', /Invalid date-time/, { state: 'authenticated' })
    bad('a SEARCH SINCE "  7-feb-1994"', /Invalid date/)
    bad('a APPEND x "007-Feb-1994 22:43:04 -0800" {1}\r\nx', /Invalid date-time/, { state: 'authenticated' })
  })

  test('mailbox names: INBOX folding, modified UTF-7, UTF-8', () => {
    const name = (text: string, s: Partial<ParserState> = {}) =>
      (ok(text, { state: 'authenticated', ...s }) as unknown as { mailbox: { name: string } }).mailbox.name
    assert.equal(name('a SELECT inBox'), 'INBOX')
    assert.equal(name('a SELECT "~peter/mail/&U,BTFw-/&ZeVnLIqe-"'), '~peter/mail/台北/日本語')
    assert.equal(name('a SELECT "a&-b"'), 'a&b')
    assert.equal(name('a SELECT "日本"', { utf8Accept: true }), '日本')
    bad('a SELECT "&Jjo"', /modified UTF-7/, { state: 'authenticated' })
    bad('a SELECT "日本"', /modified UTF-7/, { state: 'authenticated' })
    const r = parseText(Buffer.from('a SELECT {1}\r\n\xff\r\n', 'latin1'), { state: 'authenticated', utf8Accept: true })
    assert.match((r as ParseError).reason, /not valid UTF-8/)
  })

  test('nesting is bounded (08 §7)', () => {
    const p = createParser({ limits: { maxNesting: 3 } })
    const [deep] = frames('a SEARCH ((((ALL))))\r\n')
    assert.match((p.parse(deep as never, state()) as ParseError).reason, /Too deeply nested/)
    const [nots] = frames('a SEARCH NOT NOT NOT NOT ALL\r\n')
    assert.match((p.parse(nots as never, state()) as ParseError).reason, /Too deeply nested/)
    const q = createParser({ limits: { maxSearchKeys: 2 } })
    const [many] = frames('a SEARCH ALL SEEN DRAFT\r\n')
    assert.match((q.parse(many as never, state()) as ParseError).reason, /Too many search keys/)
  })
})

describe('mUTF-7', () => {
  test('encode and strict decode are inverse', () => {
    for (const s of ['', 'plain', 'a&b', '台北', 'x\u00e9y', '😀', '&&']) assert.equal(decodeMutf7(encodeMutf7(s)), s)
  })

  test('decode refuses non-canonical and broken forms', () => {
    for (const raw of ['&', '&Jjo', '&AGE-', '&Jj!-', '&2D3c-', '&AAA-', 'a\u00e9', '&ZeVnLIqe-&ZeVnLIqe-'])
      assert.equal(decodeMutf7(raw), null, raw)
  })
})
