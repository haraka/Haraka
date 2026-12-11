import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { Command, ParseError, ParserState } from '../../src/imap/ast.ts'
import { createParser } from '../../src/imap/parser/index.ts'
import { toJson } from './support/json.ts'
import { frames, isError, parseText, state } from './support/parse.ts'

const AUTH = { state: 'authenticated' } as const
const ok = (text: string, s: Partial<ParserState> = {}, caps?: readonly string[]): unknown => {
  const r = parseText(text, s, caps ? { capabilities: caps } : {})
  assert.ok(!isError(r), `${text}: ${(r as ParseError).reason}`)
  const { tag: _tag, ...rest } = toJson(r) as Record<string, unknown>
  return rest
}
const bad = (text: string, reason: RegExp, s: Partial<ParserState> = {}, caps?: readonly string[]) => {
  const r = parseText(text, s, caps ? { capabilities: caps } : {})
  assert.ok(isError(r), `${text} parsed: ${JSON.stringify(toJson(r))}`)
  assert.match(r.reason, reason, text)
}
const mbox = (name: string) => ({ name, raw: { bytes: name } })

describe('parser: not-authenticated commands', () => {
  const NA = { state: 'not-authenticated' } as const
  test('AUTHENTICATE with and without an initial response', () => {
    assert.deepEqual(ok('a AUTHENTICATE plain', NA), {
      name: 'AUTHENTICATE',
      mechanism: 'PLAIN',
      initialResponse: null,
    })
    assert.deepEqual(ok('a AUTHENTICATE PLAIN =', NA), {
      name: 'AUTHENTICATE',
      mechanism: 'PLAIN',
      initialResponse: '=',
    })
    bad('a AUTHENTICATE PLAIN abc', /Invalid base64/, NA)
  })
})

describe('parser: authenticated commands', () => {
  test('SELECT parameters (RFC 7162)', () => {
    assert.deepEqual(ok('a SELECT x (CONDSTORE)', AUTH), {
      name: 'SELECT',
      mailbox: mbox('x'),
      params: { condstore: true },
    })
    assert.deepEqual(ok('a EXAMINE x (QRESYNC (67890007 90060115194045000 41,43:211,214:541))', AUTH), {
      name: 'EXAMINE',
      mailbox: mbox('x'),
      params: {
        condstore: false,
        qresync: {
          uidValidity: 67890007,
          modseq: { bigint: '90060115194045000' },
          knownUids: {
            type: 'set',
            ranges: [
              [41, 41],
              [43, 211],
              [214, 541],
            ],
          },
        },
      },
    })
    assert.deepEqual((ok('a SELECT x (QRESYNC (1 2 (1:3 4:6)))', AUTH) as { params: unknown }).params, {
      condstore: false,
      qresync: {
        uidValidity: 1,
        modseq: { bigint: '2' },
        seqMatch: { seqs: { type: 'set', ranges: [[1, 3]] }, uids: { type: 'set', ranges: [[4, 6]] } },
      },
    })
    assert.ok(ok('a SELECT x (QRESYNC (1 2))', AUTH))
    bad('a SELECT x (QRESYNC (1 2))', /must be enabled/, { ...AUTH, enabled: new Set() })
    bad('a SELECT x (CONDSTORE CONDSTORE)', /Unknown SELECT parameter/, AUTH)
  })

  test('CREATE with USE (RFC 6154)', () => {
    assert.deepEqual(ok('a CREATE x (USE (\\Drafts \\Sent))', AUTH), {
      name: 'CREATE',
      mailbox: mbox('x'),
      use: ['\\Drafts', '\\Sent'],
    })
    bad('a CREATE x (USE () USE ())', /Unknown CREATE parameter/, AUTH)
  })

  test('LIST: selection and return options (RFC 5258, 5819, 6154, 9590)', () => {
    assert.deepEqual(
      ok('a LIST (SPECIAL-USE RECURSIVEMATCH) "" (% "x/*") RETURN (SPECIAL-USE MYRIGHTS METADATA (/shared/c))', AUTH),
      {
        name: 'LIST',
        select: ['SPECIAL-USE', 'RECURSIVEMATCH'],
        reference: mbox(''),
        patterns: [mbox('%'), mbox('x/*')],
        return: [{ option: 'SPECIAL-USE' }, { option: 'MYRIGHTS' }, { option: 'METADATA', entries: ['/shared/c'] }],
      },
    )
    // quirks table: a pattern that is not modified UTF-7 is kept as octets and matches nothing
    assert.deepEqual((ok('a LIST "" "&%"', AUTH) as { patterns: unknown }).patterns, [mbox('&%')])
    bad('a LIST (BOGUS) "" %', /Unknown LIST selection option/, AUTH)
    bad('a LIST (REMOTE RECURSIVEMATCH) "" %', /needs another selection option/, AUTH)
    bad('a LIST "" % RETURNS (CHILDREN)', /Expected RETURN/, AUTH)
    bad('a LIST "" % RETURN (BOGUS)', /Unknown LIST return option/, AUTH)
    bad('a LIST "" (', /Missing argument/, AUTH)
    bad('a LIST "" ()', /Expected a mailbox pattern/, AUTH)
    assert.deepEqual(ok('a LSUB "" *', AUTH), { name: 'LSUB', reference: mbox(''), pattern: mbox('*') })
  })

  test('APPEND: MULTIAPPEND, literal8, UTF8, CATENATE', () => {
    const multi = ok('a APPEND x {1}\r\na (\\Seen) ~{1}\r\n\0', AUTH) as { messages: unknown[] }
    assert.equal(multi.messages.length, 2)
    bad('a APPEND x {1}\r\na {1}\r\nb', /MULTIAPPEND is not supported/, AUTH, ['IMAP4rev2'])
    bad('a APPEND x {1}\r\n\0', /NUL in literal/, AUTH)
    assert.deepEqual((ok('a APPEND x UTF8 (~{2}\r\nhi)', AUTH) as { messages: unknown[] }).messages, [
      {
        flags: [],
        internalDate: null,
        data: { type: 'literal', literal: { kind: 'buffered', bytes: { bytes: 'hi' }, binary: true }, utf8: true },
      },
    ])
    bad('a APPEND x UTF8 ({2}\r\nhi)', /UTF8 needs a literal8/, AUTH)
    assert.deepEqual(
      (ok('a APPEND x CATENATE (URL "/a;UID=1" TEXT {1}\r\nz)', AUTH) as { messages: { data: unknown }[] }).messages[0]
        ?.data,
      {
        type: 'catenate',
        parts: [
          { kind: 'URL', url: '/a;UID=1' },
          { kind: 'TEXT', text: { kind: 'buffered', bytes: { bytes: 'z' }, binary: false } },
        ],
      },
    )
    bad('a APPEND x CATENATE (BLOB x)', /Invalid CATENATE part/, AUTH)
    bad('a APPEND x CATENATE (TEXT "z")', /Expected a literal/, AUTH)
    bad('a APPEND x X-EXT y', /Unknown APPEND data/, AUTH)
  })

  test('ID (RFC 2971) and its bounds', () => {
    assert.deepEqual(ok('a ID ("name" "x" "os" NIL)'), {
      name: 'ID',
      params: {
        map: [
          ['name', 'x'],
          ['os', null],
        ],
      },
    })
    assert.deepEqual(ok('a ID ()'), { name: 'ID', params: { map: [] } })
    bad(`a ID ("${'f'.repeat(31)}" "x")`, /too long/)
    bad(`a ID ("f" "${'v'.repeat(1025)}")`, /too long/)
    bad(`a ID (${Array.from({ length: 31 }, (_, i) => `"f${i}" NIL`).join(' ')})`, /too long/)
  })

  test('ENABLE, COMPRESS, NAMESPACE, IDLE, GETJMAPACCESS', () => {
    assert.deepEqual(ok('a ENABLE condstore UTF8=ACCEPT', AUTH), {
      name: 'ENABLE',
      capabilities: ['CONDSTORE', 'UTF8=ACCEPT'],
    })
    assert.deepEqual(ok('a COMPRESS deflate', AUTH), { name: 'COMPRESS', mechanism: 'DEFLATE' })
    bad('a COMPRESS LZW', /Unknown compression/, AUTH)
    assert.deepEqual(ok('a GETJMAPACCESS', AUTH), { name: 'GETJMAPACCESS' })
  })

  test('QUOTA (RFC 9208)', () => {
    assert.deepEqual(ok('a SETQUOTA "" (STORAGE 512 MESSAGE 1000)', AUTH), {
      name: 'SETQUOTA',
      root: '',
      limits: {
        map: [
          ['STORAGE', 512],
          ['MESSAGE', 1000],
        ],
      },
    })
    assert.deepEqual(ok('a SETQUOTA x ()', AUTH), { name: 'SETQUOTA', root: 'x', limits: { map: [] } })
    assert.deepEqual(ok('a GETQUOTAROOT INBOX', AUTH), { name: 'GETQUOTAROOT', mailbox: mbox('INBOX') })
  })

  test('ACL (RFC 4314)', () => {
    assert.deepEqual(ok('a SETACL x fred +rwi', AUTH), {
      name: 'SETACL',
      mailbox: mbox('x'),
      identifier: 'fred',
      rights: '+rwi',
    })
    assert.deepEqual(ok('a LISTRIGHTS x fred', AUTH), { name: 'LISTRIGHTS', mailbox: mbox('x'), identifier: 'fred' })
  })

  test('METADATA (RFC 5464): options before or after the mailbox, server entries', () => {
    assert.deepEqual(ok('a GETMETADATA (DEPTH infinity MAXSIZE 10) "" (/shared/a /private/b)', AUTH), {
      name: 'GETMETADATA',
      mailbox: null,
      entries: ['/shared/a', '/private/b'],
      options: { depth: 'infinity', maxSize: 10 },
    })
    assert.deepEqual((ok('a GETMETADATA x (DEPTH 0) /a', AUTH) as { options: unknown }).options, { depth: 0 })
    assert.deepEqual((ok('a GETMETADATA x (DEPTH 1) /a', AUTH) as { options: unknown }).options, { depth: 1 })
    assert.deepEqual((ok('a GETMETADATA x ("/a" "/b")', AUTH) as { entries: unknown }).entries, ['/a', '/b'])
    assert.deepEqual((ok('a GETMETADATA x (M6 DEPTHS DEPTH)', AUTH) as { entries: unknown }).entries, [
      'M6',
      'DEPTHS',
      'DEPTH',
    ])
    bad('a GETMETADATA (DEPTH 2) x /a', /Invalid DEPTH/, AUTH)
    bad('a GETMETADATA (DEPTH 1 DEPTH 0) x /a', /Unknown GETMETADATA option/, AUTH)
    assert.deepEqual(ok('a SETMETADATA "" (/shared/a NIL /shared/b ~{1}\r\n\0)', AUTH), {
      name: 'SETMETADATA',
      mailbox: null,
      entries: [
        { name: '/shared/a', value: null },
        { name: '/shared/b', value: { bytes: '\0' } },
      ],
    })
  })
})

describe('parser: selected commands', () => {
  test('EXPUNGE and UID EXPUNGE', () => {
    assert.deepEqual(ok('a EXPUNGE'), { name: 'EXPUNGE', uids: null })
    assert.deepEqual(ok('a UID EXPUNGE 3:5'), { name: 'EXPUNGE', uids: { type: 'set', ranges: [[3, 5]] } })
  })

  test('STORE UNCHANGEDSINCE (RFC 7162)', () => {
    assert.deepEqual(ok('a STORE 1 (UNCHANGEDSINCE 0) FLAGS ()'), {
      name: 'STORE',
      uid: false,
      set: { type: 'set', ranges: [[1, 1]] },
      op: '',
      silent: false,
      flags: [],
      unchangedSince: { bigint: '0' },
    })
    bad('a STORE 1 (UNCHANGEDSINCE 1 UNCHANGEDSINCE 2) FLAGS ()', /Invalid STORE modifier/)
  })

  test('FETCH: sections, partials, BINARY, PREVIEW, modifiers', () => {
    const items = (t: string, s?: Partial<ParserState>, caps?: readonly string[]) =>
      (ok(t, s, caps) as { items: unknown }).items
    assert.deepEqual(items('a FETCH 1 (BODY[1.2.MIME] BODY.PEEK[3.HEADER.FIELDS.NOT (X-A)]<0.10> BODY[1])'), [
      { item: 'BODY[]', section: { part: [1, 2], text: 'MIME' }, peek: false },
      {
        item: 'BODY[]',
        section: { part: [3], text: 'HEADER.FIELDS.NOT', fields: ['X-A'] },
        peek: true,
        partial: { offset: 0, length: 10 },
      },
      { item: 'BODY[]', section: { part: [1] }, peek: false },
    ])
    assert.deepEqual(items('a FETCH 1 (BINARY[1.2] BINARY.PEEK[]<5.5> BINARY.SIZE[3])'), [
      { item: 'BINARY[]', section: { part: [1, 2] }, peek: false },
      { item: 'BINARY[]', section: { part: [] }, peek: true, partial: { offset: 5, length: 5 } },
      { item: 'BINARY.SIZE', section: { part: [3] } },
    ])
    assert.deepEqual(items('a FETCH 1 fast'), [{ item: 'FLAGS' }, { item: 'INTERNALDATE' }, { item: 'RFC822.SIZE' }])
    bad('a FETCH 1 BINARY[1.TEXT]', /Expected "\]"/)
    bad('a FETCH 1 BODY[MIME]', /Invalid section/)
    bad('a FETCH 1 BODY[1.FOO]', /Invalid section/)
    bad('a FETCH 1 RFC822.FOO', /Unknown FETCH attribute/)
    bad('a FETCH 1 UID[1]', /Unknown FETCH attribute UID/)
    bad('a FETCH 1 (PREVIEW (FUZZY))', /Unknown PREVIEW modifier/)
    assert.deepEqual(items('a FETCH 1 PREVIEW'), [{ item: 'PREVIEW', lazy: false }])
    assert.deepEqual(
      (ok('a UID FETCH 1 FLAGS (PARTIAL -1:-10 CHANGEDSINCE 5 VANISHED)') as { modifiers: unknown }).modifiers,
      {
        changedSince: { bigint: '5' },
        vanished: true,
        partial: [-1, -10],
      },
    )
    bad('a FETCH 1 FLAGS (CHANGEDSINCE 5 VANISHED)', /VANISHED needs UID FETCH/)
    bad('a UID FETCH 1 FLAGS (VANISHED)', /VANISHED needs UID FETCH/)
    bad('a FETCH 1 FLAGS (BOGUS)', /Invalid FETCH modifier/)
    bad('a FETCH 1 FLAGS x', /extra arguments/)
  })

  test('SEARCH: keys, charsets, return options', () => {
    const keys = (t: string, caps?: readonly string[]) => (ok(t, {}, caps) as { keys: unknown }).keys
    assert.deepEqual(keys('a SEARCH HEADER X-Spam yes'), { key: 'HEADER', name: 'X-Spam', value: 'yes' })
    assert.deepEqual(keys('a SEARCH OLDER 10 YOUNGER 5 EMAILID M1 SAVEDATESUPPORTED (SEEN)'), {
      key: 'AND',
      of: [
        { key: 'OLDER', seconds: 10 },
        { key: 'YOUNGER', seconds: 5 },
        { key: 'EMAILID', id: 'M1' },
        { key: 'SAVEDATESUPPORTED' },
        { key: 'SEEN' },
      ],
    })
    assert.deepEqual(keys('a SEARCH (SEEN DRAFT)'), { key: 'AND', of: [{ key: 'SEEN' }, { key: 'DRAFT' }] })
    assert.deepEqual(keys('a SEARCH FILTER on-the-road', ['FILTERS']), { key: 'FILTER', name: 'on-the-road' })
    assert.deepEqual(keys('a SEARCH MODSEQ "/flags/\\\\draft" shared 5'), {
      key: 'MODSEQ',
      modseq: { bigint: '5' },
      entry: { name: '/flags/\\draft', type: 'shared' },
    })
    bad('a SEARCH MODSEQ "/bogus" all 5', /Invalid MODSEQ entry name/)
    bad('a SEARCH MODSEQ "/flags/x" every 5', /Invalid MODSEQ entry type/)
    bad('a SEARCH EMAILID a.b', /Invalid object id/)
    bad('a SEARCH "x"', /Expected an atom/)
    bad('a SEARCH BOGUS', /Unknown search key/)
    const latin = parseText(Buffer.from('a SEARCH CHARSET ISO-8859-1 SUBJECT {1}\r\n\xe9\r\n', 'latin1')) as {
      keys: unknown
    }
    assert.deepEqual(latin.keys, { key: 'SUBJECT', value: 'é' })
    const unknown = parseText(Buffer.from('a SEARCH CHARSET X-NOPE SUBJECT {1}\r\n\xe9\r\n', 'latin1')) as {
      charset: string
      keys: unknown
    }
    assert.deepEqual([unknown.charset, unknown.keys], ['X-NOPE', { key: 'SUBJECT', value: 'é' }])
    assert.deepEqual((ok('a SEARCH RETURN (CONTEXT UPDATE PARTIAL 1:5) ALL') as { return: unknown }).return, [
      { option: 'CONTEXT' },
      { option: 'UPDATE' },
      { option: 'PARTIAL', range: [1, 5] },
    ])
    assert.deepEqual((ok('a SEARCH (ALL)') as { return: unknown }).return, null)
    assert.deepEqual((ok('a SEARCH CHARSET "utf-8" ALL') as { charset: unknown }).charset, 'UTF-8')
  })

  test('SORT, THREAD, CANCELUPDATE, REPLACE, UIDBATCHES', () => {
    assert.deepEqual(ok('a UID SORT RETURN (COUNT) (REVERSE DATE DISPLAYFROM) utf-8 ALL'), {
      name: 'SORT',
      uid: true,
      criteria: [
        { key: 'DATE', reverse: true },
        { key: 'DISPLAYFROM', reverse: false },
      ],
      charset: 'UTF-8',
      return: [{ option: 'COUNT' }],
      keys: { key: 'ALL' },
    })
    bad('a THREAD BOGUS UTF-8 ALL', /Unknown THREAD algorithm/)
    assert.deepEqual(ok('a CANCELUPDATE "B01" "B02"'), { name: 'CANCELUPDATE', tags: ['B01', 'B02'] })
    bad('a CANCELUPDATE B01', /Expected a quoted tag/)
    assert.deepEqual((ok('a REPLACE * x {1}\r\nz') as { target: unknown }).target, '*')
    assert.deepEqual(ok('a UIDBATCHES 500'), { name: 'UIDBATCHES', size: 500 })
    assert.deepEqual(ok('a UIDBATCHES 500 10:20'), { name: 'UIDBATCHES', size: 500, range: [10, 20] })
  })
})

describe('parser: robustness', () => {
  test('a missing argument and a wrong one are told apart', () => {
    bad('a SEARCH KEYWORD ', /Missing argument/)
    bad('a ENABLE (', /Expected an atom/)
    bad('a FETCH 1 ', /Missing argument/)
    bad('a FETCH 1 [', /Expected a keyword/)
    bad('a ID ("a" ', /Missing argument/)
    bad('a ID (x', /Expected a string/)
    bad('a ID ("a" NILX)', /Expected a string/)
    bad('a LOGIN ', /Missing argument/, { state: 'not-authenticated' })
    bad('a LOGIN (', /Expected a string/, { state: 'not-authenticated' })
  })

  test('an empty frame and a stack overflow both come back as ParseError', () => {
    const p = createParser()
    assert.match((p.parse({ lines: [], literals: [] }, state()) as ParseError).reason, /Empty command/)
    const deep = createParser({ limits: { maxNesting: 1e9, maxSearchKeys: 1e9 } })
    const [frame] = frames(`a SEARCH ${'NOT '.repeat(200_000)}ALL\r\n`)
    assert.match((deep.parse(frame as never, state()) as ParseError).reason, /^Internal error/)
  })
})

void (null as unknown as Command)
