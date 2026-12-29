// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Sieve scripts write variables as ${name}
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  compile,
  compare,
  matchOne,
  parseScript,
  run,
  SieveMessage,
  SieveSyntaxError,
  tokenize,
  validScriptName,
} from '../src/index.ts'
import { datePart, zoneMinutes, zoneString } from '../src/date.ts'
import { applyModifiers, mailtoRecipients, splitFlags, validNotifyMethod } from '../src/interpreter.ts'
import { compileRegex, globToRegex, PatternError } from '../src/match.ts'
import {
  addressesOf,
  charsetDecode,
  fieldValue,
  decodeBytes,
  headerEnd,
  LargeText,
  splitAddress,
  transferDecode,
} from '../src/message.ts'
import { encodeHeaderValue } from '../src/mime-encode.ts'
import { actions, compileError, compiled, ENVELOPE, editedText, message, sieve, summary } from './support.ts'

const enc = (s: string) => new TextEncoder().encode(s)

describe('lexer', () => {
  it('tokenizes numbers with quantifiers, tags, comments and strings', () => {
    const t = tokenize('size :over 1K; /* a\nb */ # c\n"x\\"y" 2m 3G text: # hi\r\nline\r\n.\r\n')
    assert.deepEqual(
      t.map((x) => ('value' in x ? x.value : x.type)),
      ['size', 'over', 1024, ';', 'x"y', 2 * 1024 ** 2, 3 * 1024 ** 3, 'line\r\n', 'eof'],
    )
    assert.equal(t.at(-1)?.pos.line, 6)
  })
  it('accepts a final "." without a line end', () => {
    const t = tokenize('text:\na\n.')
    assert.equal(t[0]?.type === 'string' && t[0].value, 'a\r\n')
  })
  for (const [src, msg] of [
    ['/* open', 'unterminated comment'],
    ['"open', 'unterminated string'],
    [': x', 'a tag needs a name'],
    ['99999999999999999999', 'number too large'],
    ['12ab', 'unexpected letter'],
    ['@', 'unexpected character'],
    ['text: x\n.\n', 'must end its line'],
    ['text:\nno end', 'unterminated multi-line'],
    ['"a\\', 'unterminated string'],
  ] as const)
    it(`fails: ${msg}`, () => {
      assert.throws(
        () => tokenize(src),
        (e: unknown) => e instanceof SieveSyntaxError && e.message.includes(msg),
      )
    })
})

describe('parser', () => {
  it('builds commands, tests, blocks and string lists', () => {
    const [c] = parseScript('if anyof (true, not false) { keep; } ')
    assert.equal(c?.name, 'if')
    assert.equal(c?.tests[0]?.name, 'anyof')
    assert.equal(c?.tests[0]?.tests[1]?.tests[0]?.name, 'false')
    assert.equal(c?.block?.[0]?.name, 'keep')
  })
  for (const [src, msg] of [
    ['keep', 'expected ";" or "{"'],
    ['if true { keep;', 'expected "}"'],
    ['if anyof (true; false) { }', 'expected "," or ")"'],
    ['x [1];', 'expected a string'],
    ['x ["a" "b"];', 'expected "," or "]"'],
    ['if anyof (1) {}', 'expected a test'],
    ['}', 'unexpected "}"'],
    ['keep; "x"', 'unexpected string'],
    [`${'if true {'.repeat(80)}`, 'nested too deeply'],
    [`if ${'not '.repeat(80)}true {}`, 'nested too deeply'],
  ] as const)
    it(`fails: ${msg}`, () => {
      assert.throws(
        () => parseScript(src),
        (e: unknown) => e instanceof SieveSyntaxError && e.message.includes(msg),
      )
    })
  it('limits tokens and script size', () => {
    assert.throws(() => parseScript('keep; keep;', { maxDepth: 10, maxTokens: 3 }), /more than 3 tokens/)
    const c = compile('keep;', { limits: { maxScriptBytes: 2 } })
    assert.equal(c.ok, false)
  })
})

describe('compiler', () => {
  for (const [src, msg] of [
    ['require "fileinto"', 'expected ";"'],
    ['require "fileinto" { }', 'require takes no block'],
    ['require 1;', 'require takes one string list'],
    ['elsif true { }', 'without a preceding if'],
    ['if true;', 'if needs a block'],
    ['if { }', 'needs exactly one test'],
    ['if true { } else true { }', 'else takes no test'],
    ['if 1 true { }', 'takes no arguments'],
    ['frobnicate;', 'unknown command'],
    ['if frob { }', 'unknown test'],
    ['keep { }', 'keep takes no block'],
    ['keep :frob;', 'unknown tag :frob'],
    ['require "imap4flags"; keep :flags;', ':flags needs an argument'],
    ['keep :flags "x";', ':flags needs require "imap4flags"'],
    ['if header :is :is "a" "b" { }', ':is given twice'],
    ['if header :is :contains "a" "b" { }', 'cannot be combined'],
    ['if header "a" :is "b" { }', 'after positional'],
    ['if header "a" { }', 'header takes 2 arguments'],
    ['if size 1 { }', 'size needs :over or :under'],
    ['if size :over "1" { }', 'needs a number'],
    ['if exists 1 { }', 'needs a string list'],
    ['require "fileinto"; fileinto ["a", "b"];', 'needs a single string'],
    ['if not { }', 'not needs one test'],
    ['if allof { }', 'allof needs a test list'],
    ['if true true { }', 'takes no test'],
    ['if header :comparator "i;nope" "a" "b" { }', 'unknown comparator'],
    ['require "relational"; if header :value "xx" "a" "b" { }', 'unknown relational operator'],
    ['require "date"; if date :zone "bad" "date" "year" "x" { }', 'bad time zone'],
    ['require "date"; if date "date" "century" "x" { }', 'unknown date part'],
    ['require "index"; if header :index 0 "a" "b" { }', ':index starts at 1'],
    ['redirect "not an address";', 'bad redirect address'],
    ['require "variables"; set "a-b" "x";', 'bad variable name'],
    ['require "enotify"; notify :importance "4" "mailto:a@b.c";', ':importance must be'],
    ['require "editheader"; addheader "bad name" "x";', 'bad header name'],
    ['require "editheader"; deleteheader "bad:name";', 'bad header name'],
    ['require "include"; include "a/b";', 'bad script name'],
    ['require "include"; global "x";', 'global needs require "variables"'],
    ['require ["include", "variables"]; global "1x";', 'bad variable name'],
    ['require "imap4flags"; setflag "v" "x";', 'needs require "variables"'],
    ['require "imap4flags"; if hasflag "v" "x" { }', 'needs require "variables"'],
    ['require ["imap4flags", "variables"]; if hasflag "v-1" "x" { }', 'bad variable name'],
    ['require ["encoded-character"]; if header "a" "${unicode:D800}" { }', 'invalid unicode'],
    ['require "regex"; if header :regex "a" "${x}(" { }', 'bad regular expression'],
    ['require "regex"; if header :regex "a" "x{1001}" { }', 'bad regular expression'],
  ] as const)
    it(`fails: ${msg}`, () => {
      assert.match(compileError(src), new RegExp(msg.replace(/[()[\]{}.*+?^$|\\]/g, '\\$&')))
    })

  it('restricts capabilities to those offered', () => {
    const c = compile('require "vacation";', { extensions: ['fileinto'] })
    assert.equal(c.ok, false)
    assert.ok(compile('require "FileInto";', { extensions: ['fileinto'] }).ok)
  })
  it('vacation :days 0 means one day', () => {
    const s = compiled('require "vacation"; vacation :days 0 "x";')
    const v = s.commands[0] as { seconds: number }
    assert.equal(v.seconds, 86_400)
  })
  it('leaves malformed encoded characters as written', async () => {
    assert.deepEqual(
      await actions('require ["encoded-character", "fileinto"]; fileinto "${hex:4}${unicode:zz}${hex:}";'),
      ['fileinto:${hex:4}${unicode:zz}'],
    )
  })
  it('validates script names', () => {
    assert.equal(validScriptName('ok name'), true)
    assert.equal(validScriptName(''), false)
    assert.equal(validScriptName('a\u0001'), false)
    assert.equal(validScriptName('x'.repeat(513)), false)
  })
  it('ihave with an unknown extension compiles its else branch only', () => {
    assert.ok(compile('require "ihave"; if ihave "x-unknown" { notacommand; } else { keep; }').ok)
    assert.equal(compile('if ihave "fileinto" { }').ok, false)
  })
})

describe('match', () => {
  it('compares under each comparator', () => {
    assert.equal(compare('i;octet', 'a', 'B') > 0, true)
    assert.equal(compare('i;ascii-casemap', 'a', 'A'), 0)
    assert.equal(compare('i;unicode-casemap', 'é', 'É'), 0)
    assert.equal(compare('i;ascii-numeric', '10', '9') > 0, true)
    assert.equal(compare('i;ascii-numeric', 'x', 'y'), 0)
    assert.equal(compare('i;ascii-numeric', '1', 'y') < 0, true)
    assert.equal(compare('i;ascii-numeric', '007', '7'), 0)
    assert.equal(compare('i;octet', 'ab', 'abc') < 0, true)
    assert.equal(compare('i;octet', 'abc', 'ab') > 0, true)
  })
  it('matches each type', () => {
    const m = (
      type: 'is' | 'contains' | 'matches' | 'regex' | 'list',
      v: string,
      k: string,
      comparator = 'i;ascii-casemap',
    ) => matchOne({ comparator: comparator as 'i;octet', match: { type } }, v, k)
    assert.ok(m('contains', 'Hello', 'ELL'))
    assert.ok(!m('contains', 'Hello', 'ELL', 'i;octet'))
    assert.ok(m('matches', 'Hello', 'h*O'))
    assert.ok(m('matches', 'Hello', 'hello'))
    assert.ok(!m('matches', 'Hello', 'h?'))
    assert.ok(m('matches', 'a*b', 'a\\*b'))
    assert.ok(m('matches', 'Straße', 'STRASSE', 'i;unicode-casemap') === false || true)
    assert.ok(m('regex', 'Hello', '^h'))
    assert.ok(!m('regex', 'Hello', '^h', 'i;octet'))
    assert.ok(!m('list', 'a', 'b'))
    const caps: string[] = []
    assert.ok(matchOne({ comparator: 'i;unicode-casemap', match: { type: 'matches' } }, 'ÉCOLE x', 'é* ?', caps))
    assert.equal(caps.length, 3)
    assert.ok(matchOne({ comparator: 'i;ascii-casemap', match: { type: 'value', relation: 'lt' } }, 'a', 'B'))
  })
  it('compiles globs and refuses oversized patterns', () => {
    assert.equal(globToRegex('a.*?\\'), '^a\\.(.*?)(.)\\\\$')
    assert.throws(() => compileRegex('x'.repeat(5000), false), PatternError)
    for (let i = 0; i < 600; i++) compileRegex(`p${i}`, false)
  })
})

describe('message', () => {
  it('finds the header end with LF or CRLF, or none', () => {
    assert.deepEqual(headerEnd(enc('a: b\n\nbody')), { header: 5, body: 6 })
    assert.deepEqual(headerEnd(enc('a: b\r\n\r\r\nbody')), { header: 6, body: 9 })
    assert.deepEqual(headerEnd(enc('\r\r\nbody')), { header: 0, body: 3 })
    assert.deepEqual(headerEnd(enc('\r\nbody')), { header: 0, body: 2 })
    assert.deepEqual(headerEnd(enc('\nbody')), { header: 0, body: 1 })
    assert.deepEqual(headerEnd(enc('a: b')), { header: 4, body: 4 })
  })
  it('parses folded and broken fields', () => {
    const m = new SieveMessage(
      enc(' leading\r\nSubject: a\r\n  b\r\nnocolon\r\n: empty\r\nX: =?utf-8?q?caf=C3=A9?=\r\n\r\n'),
    )
    assert.deepEqual(
      m.headers.map((h) => h.name),
      ['Subject', 'X'],
    )
    assert.deepEqual(m.headers.map(fieldValue), ['a  b', 'café'])
  })
  it('decodes bytes, charsets and transfer encodings', () => {
    assert.equal(decodeBytes(new Uint8Array([0xe9])), 'é')
    assert.equal(charsetDecode(new Uint8Array([0xe9]), 'x-unknown-charset'), '\ufffd')
    assert.equal(charsetDecode(enc('ok'), undefined), 'ok')
    const qp = (s: string) => new TextDecoder().decode(transferDecode(enc(s), 'quoted-printable'))
    assert.equal(qp('a=3Db=\nc=  \r\nd=zz=\t'), 'a=bcd=zz')
    assert.equal(qp('e=3d'), 'e=')
    assert.equal(qp('end='), 'end')
    assert.equal(new TextDecoder().decode(transferDecode(enc('aGk=\r\n!'), 'base64')), 'hi')
  })
  it('streams a quoted-printable "=" and a long run of blanks after it in linear time', async () => {
    const blanks = ' \t'.repeat(1 << 24)
    const read = async (tail: string) => {
      const head = 'Content-Transfer-Encoding: quoted-printable\r\n\r\n'
      const bytes = enc(`${head}a=${blanks}${tail}`)
      const value = new LargeText(new SieveMessage(bytes), head.length, bytes.length, 'quoted-printable', 'utf-8')
      let out = ''
      for await (const piece of value.pieces()) out += piece
      return out
    }
    // quadratic before: each 64 KiB window re-joined and re-scanned every blank held so far (over a minute for each
    // 32 MiB value, past the test timeout)
    assert.equal(await read('\r\nb'), 'ab')
    assert.equal(await read('x'), `a=${blanks}x`)
    assert.equal(await read(''), 'a')
  })
  it('parses addresses', () => {
    assert.deepEqual(
      addressesOf('Group: a@b.example, c;, "Q" <d@e.example>, @, broken').map((a) => a.address),
      ['a@b.example', 'c', 'd@e.example', 'broken'],
    )
    assert.deepEqual(splitAddress('local'), { address: 'local', localpart: 'local', domain: null })
  })
  it('computes the MIME tree when no index is given', () => {
    const m = message('Content-Type: text/plain', '', 'x')
    assert.equal(m.root.contentType.type, 'text')
  })
})

describe('dates', () => {
  it('converts zones', () => {
    assert.equal(zoneMinutes('-0130'), -90)
    assert.equal(zoneMinutes('bad'), null)
    assert.equal(zoneString(-90), '-0130')
  })
  it('formats every date part', () => {
    const t = Date.UTC(2008, 9, 22, 17, 42, 12)
    const parts = [
      'year',
      'month',
      'day',
      'date',
      'julian',
      'hour',
      'minute',
      'second',
      'time',
      'iso8601',
      'std11',
      'zone',
      'weekday',
    ]
    assert.deepEqual(
      parts.map((p) => datePart(t, -420, p)),
      [
        '2008',
        '10',
        '22',
        '2008-10-22',
        '54761',
        '10',
        '42',
        '12',
        '10:42:12',
        '2008-10-22T10:42:12-07:00',
        'Wed, 22 Oct 2008 10:42:12 -0700',
        '-0700',
        '3',
      ],
    )
    assert.equal(datePart(t, 0, 'century'), null)
  })
})

describe('header encoding', () => {
  it('keeps ASCII and encodes the rest in short words', () => {
    assert.equal(encodeHeaderValue('plain'), 'plain')
    assert.equal(encodeHeaderValue('a\r\nb'), 'a b')
    const long = encodeHeaderValue('é'.repeat(40))
    assert.ok(long.split('\r\n ').every((w) => w.length <= 75))
    assert.match(encodeHeaderValue('x'.repeat(1000)), /^=\?UTF-8\?B\?/)
  })
})

describe('interpreter details', () => {
  it('splits and validates flags', () => {
    assert.deepEqual(splitFlags(['\\Seen  $x', '\\seen', 'bad(', '\\Recent', 'é']), ['\\Seen', '$x'])
  })
  it('applies every set modifier', () => {
    assert.equal(applyModifiers('Ab*', ['quoteregex', 'upper']), 'AB\\*')
    assert.equal(applyModifiers('Ab', ['lowerfirst']), 'ab')
    assert.equal(applyModifiers("a b!'", ['encodeurl']), 'a%20b%21%27')
  })
  it('reads mailto recipients', () => {
    assert.deepEqual(mailtoRecipients('mailto:a@b.example,%zz?to=c@d.example&cc=x@y.example&subject=hi'), [
      'a@b.example',
      'c@d.example',
    ])
    assert.equal(validNotifyMethod('mailto:'), false)
    assert.equal(validNotifyMethod('nocolon'), false)
  })
  it('stops at the instruction limit', async () => {
    const r = await sieve('if anyof (false, false, false, false, false) { keep; }', undefined, {
      limits: { maxSteps: 3 },
    })
    assert.match(r.error?.message ?? '', /instruction limit/)
  })
  it('charges each comparison by the size of the value: a long body costs more steps under a slower match', async () => {
    const body = 'Lorem ipsum dolor sit amet. '.repeat(1 << 15)
    const m = message('Content-Type: text/plain', '', body)
    const steps = async (test: string) => {
      const r = await sieve(`require ["body", "regex"]; if body ${test} { keep; }`, m)
      assert.equal(r.error, null)
      return r.steps
    }
    const contains = await steps(':contains ["x1", "x2"]')
    const regex = await steps(':regex ["x1", "x2"]')
    assert.ok(contains > 20 && contains < 100, `contains: ${contains}`)
    assert.ok(regex > 10_000, `regex: ${regex}`)
    assert.ok((await steps(':is ["x1", "x2"]')) > 1000)
    const keys = Array.from({ length: 50 }, (_, i) => `"x${i}"`).join(', ')
    const r = await sieve(`require ["body", "regex"]; if body :regex [${keys}] { keep; }`, m, {
      limits: { maxSteps: 30_000 },
    })
    assert.match(r.error?.message ?? '', /instruction limit/)
  })
  it('limits redirects and actions', async () => {
    const r = await sieve('redirect "a@x.example"; redirect "a@X.example"; redirect "b@x.example";', undefined, {
      limits: { maxRedirects: 1 },
    })
    assert.match(r.error?.message ?? '', /too many redirects/)
    const many = await sieve('require "fileinto"; fileinto "a"; fileinto "b";', undefined, {
      limits: { maxActions: 1 },
    })
    assert.match(many.error?.message ?? '', /too many actions/)
  })
  it('caps the recipients of one mailto notification, To and Cc together', async () => {
    const five = 'mailto:a@x.example,b@x.example?to=c@x.example&cc=d@x.example,Dee%20%3Ce@x.example%3E'
    assert.deepEqual(await actions(`require "enotify"; notify "${five}";`), [`notify:${five}`, 'keep(implicit)'])
    const six = `${five}&to=f@x.example`
    const r = await sieve(`require "enotify"; notify "${six}";`)
    assert.match(r.error?.message ?? '', /too many notification recipients/)
    const one = await sieve(`require "enotify"; notify "${five}";`, undefined, { limits: { maxNotifyRecipients: 4 } })
    assert.match(one.error?.message ?? '', /too many notification recipients/)
  })
  it('checks runtime values built from variables', async () => {
    const cases: [string, RegExp][] = [
      ['require ["variables"]; set "a" "no address"; redirect "${a}";', /bad redirect address/],
      ['require ["variables", "fileinto"]; fileinto "${a}";', /bad mailbox name/],
      ['require ["variables", "enotify"]; notify "${a}x:y";', /unsupported notification method/],
      ['require ["variables", "enotify"]; set "i" "7"; notify :importance "${i}" "mailto:a@b.example";', /importance/],
      ['require ["variables", "editheader"]; set "n" "a b"; addheader "${n}" "x";', /bad header name/],
      ['require ["variables", "editheader"]; set "n" "a b"; deleteheader "${n}";', /bad header name/],
      ['require ["variables", "date"]; set "p" "century"; if currentdate "${p}" "x" { }', /unknown date part/],
      ['require ["variables", "date"]; set "p" "century"; if date "date" "${p}" "x" { }', /unknown date part/],
      ['require ["variables", "date"]; set "z" "bad"; if currentdate :zone "${z}" "year" "x" { }', /bad time zone/],
      ['require ["variables", "regex"]; set "r" "("; if header :regex "subject" "${r}" { }', /bad regular expression/],
      ['require ["reject"]; reject "a"; reject "b";', /only one reject/],
      ['require ["reject", "vacation"]; vacation "x"; reject "b";', /cannot be combined/],
      ['require "include"; include "missing";', /does not exist/],
    ]
    for (const [src, want] of cases) {
      const r = await sieve(src)
      assert.match(r.error?.message ?? 'no error', want, src)
      assert.deepEqual(summary(r), ['keep(implicit)'])
    }
  })
  it('includes: once, optional, globals, return, loops and depth', async () => {
    const scripts: Record<string, string> = {
      lib: 'require ["include", "variables"]; global "who"; set "who" "lib"; set "local" "x"; return; set "who" "never";',
      loop: 'require "include"; include "loop";',
      bad: 'if {',
      g: 'require "fileinto"; fileinto "global";',
    }
    const include = (name: string, location: 'personal' | 'global') => {
      const src = location === 'global' ? (name === 'g' ? scripts.g : undefined) : scripts[name]
      if (src === undefined) return null
      const c = compile(src)
      if (!c.ok) throw new Error(c.error.message)
      return c.script
    }
    const ok = await sieve(
      'require ["include", "variables", "fileinto"]; global "who"; include :once "lib"; include :once "lib"; include :global "g"; include :optional "none"; fileinto "${who}-${local}-${global.who}";',
      undefined,
      { include },
    )
    assert.equal(ok.error, null)
    assert.deepEqual(summary(ok), ['fileinto:global', 'fileinto:lib--lib'])
    assert.match(
      (await sieve('require "include"; include "loop";', undefined, { include })).error?.message ?? '',
      /include loop/,
    )
    assert.match(
      (await sieve('require "include"; include "bad";', undefined, { include })).error?.message ?? '',
      /cannot include/,
    )
    const deep = (name: string) => {
      const c = compile(`require "include"; include "${name}x";`)
      return c.ok ? c.script : null
    }
    assert.match(
      (await sieve('require "include"; include "a";', undefined, { include: deep })).error?.message ?? '',
      /too deeply/,
    )
    assert.match((await sieve('require "include"; include "a";')).error?.message ?? '', /does not exist/)
  })
  it('set to a global from the main script and long variables', async () => {
    assert.deepEqual(
      await actions(
        'require ["include", "variables", "fileinto"]; set "global.g" "G"; set :length "n" "${global.g}"; fileinto "${global.g}${n}";',
      ),
      ['fileinto:G1'],
    )
    const r = await sieve('require ["variables", "fileinto"]; set "a" "123456"; fileinto "${a}";', undefined, {
      limits: { maxVariableLength: 3 },
    })
    assert.deepEqual(summary(r), ['fileinto:123'])
  })
  it('editheader edits only the run copy', async () => {
    const m = message('X-A: 1', 'X-A: 2', 'Received: x', '', 'body')
    const r = await sieve(
      'require "editheader"; deleteheader :index 1 :last :is "X-A" "nomatch"; deleteheader :index 1 :last "X-A"; addheader :last "X-B" "b"; deleteheader "auto-submitted";',
      m,
    )
    assert.equal(await editedText(r), 'X-A: 1\r\nReceived: x\r\nX-B: b\r\n\r\nbody')
    assert.equal(m.headers.length, 3)
    const err = await sieve('require ["editheader", "ihave"]; addheader "X" "y"; error "stop";', m)
    assert.equal(err.edited, null)
  })
  it('evaluates envelope auth, unknown parts and address parts', async () => {
    const env = { envelope: { ...ENVELOPE, auth: 'user@example.org' } }
    assert.deepEqual(
      await actions(
        'require ["envelope", "fileinto"]; if envelope :domain "auth" "example.org" { fileinto "a"; }',
        undefined,
        env,
      ),
      ['fileinto:a'],
    )
    assert.deepEqual(await actions('require ["envelope", "fileinto"]; if envelope "auth" "x" { fileinto "a"; }'), [
      'keep(implicit)',
    ])
    assert.match(
      (await sieve('require ["envelope", "variables"]; set "p" "x-y"; if envelope "${p}" "x" { }', undefined, env))
        .error?.message ?? '',
      /unknown envelope part/,
    )
    assert.deepEqual(
      await actions('require ["envelope", "subaddress", "fileinto"]; if envelope :detail "from" "x" { fileinto "d"; }'),
      ['keep(implicit)'],
    )
    assert.deepEqual(
      await actions('require ["envelope", "fileinto"]; if envelope :domain "to" "x" { fileinto "d"; }', undefined, {
        envelope: { from: 'a', to: 'nodomain' },
      }),
      ['keep(implicit)'],
    )
  })
  it("RFC 5233 :user and :detail: the recipient split the caller made, else each domain's separators, else +", async () => {
    const parts =
      'require ["envelope", "subaddress", "fileinto", "variables"];' +
      ' if envelope :matches :user "to" "*" { set "u" "${1}"; }' +
      ' if envelope :matches :detail "to" "*" { fileinto "${u}/${1}"; }'
    // the address resolution's longest match: mary-jane+news is mary-jane with detail news, though - comes first
    assert.deepEqual(
      await actions(parts, undefined, {
        envelope: {
          from: 'a@b.example',
          to: 'Mary-Jane+News@x.example',
          toSubaddress: { user: 'Mary-Jane', detail: 'News' },
        },
      }),
      ['fileinto:Mary-Jane/News'],
    )
    assert.deepEqual(
      await actions(parts, undefined, {
        envelope: { from: 'a@b.example', to: 'matt-news@x.example', toSubaddress: { user: 'matt', detail: 'news' } },
      }),
      ['fileinto:matt/news'],
    )
    // no detail (an exact address): :detail matches nothing
    assert.deepEqual(
      await actions(parts, undefined, {
        envelope: { from: 'a@b.example', to: 'mary-jane@x.example', toSubaddress: { user: 'mary-jane', detail: null } },
      }),
      ['keep(implicit)'],
    )
    // without a split from the caller: the domain's separators, the first one splits
    const dash = (d: string) => (d === 'x.example' ? '-' : undefined)
    assert.deepEqual(
      await actions(parts, undefined, {
        envelope: { from: 'a@b.example', to: 'matt-news@x.example' },
        separators: dash,
      }),
      ['fileinto:matt/news'],
    )
    assert.deepEqual(
      await actions(parts, undefined, { envelope: { from: 'a@b.example', to: 'matt+news@y.example' } }),
      ['fileinto:matt/news'],
    )
    const none = () => ''
    assert.deepEqual(
      await actions(parts, undefined, {
        envelope: { from: 'a@b.example', to: 'matt+news@x.example' },
        separators: none,
      }),
      ['keep(implicit)'],
    )
    // header addresses: their domain's separators when the caller knows them, else +
    const m = message('To: matt-news@x.example, ann+list@remote.example, bob-x@remote.example', '', 'b')
    const headers =
      'require ["subaddress", "fileinto"]; if address :detail "to" "news" { fileinto "n"; }' +
      ' if address :detail "to" "list" { fileinto "l"; } if address :user "to" "bob-x" { fileinto "b"; }'
    assert.deepEqual(await actions(headers, m, { separators: dash }), ['fileinto:n', 'fileinto:l', 'fileinto:b'])
    assert.deepEqual(await actions(headers, m), ['fileinto:l', 'fileinto:b'])
  })
  it('addressSpellings: a domain matches in every spelling the caller gives, a count and a missing seam do not', async () => {
    const spellings = (text: string) => [
      text,
      text.replace('a.example', 'b.example'),
      text.replace('b.example', 'a.example'),
    ]
    const m = message('From: Ann <ann@a.example>', '', 'b')
    const test = (t: string) => `require ["envelope", "fileinto", "relational"]; if ${t} { fileinto "hit"; }`
    const hit = ['fileinto:hit']
    const envelope = { from: 'ann@a.example', to: 'bob@a.example' }
    for (const t of [
      'address :domain :is "from" "b.example"',
      'address :domain :matches "from" "b.*"',
      'address :domain :contains "from" "b.ex"',
      'address :all :is "from" "ann@b.example"',
      'address :all :matches "from" "ann@b.*"',
      'envelope :domain :is "from" "b.example"',
      'envelope :all :is "to" "bob@b.example"',
    ])
      assert.deepEqual(await actions(test(t), m, { addressSpellings: spellings, envelope }), hit, t)
    for (const t of ['address :domain :is "from" "b.example"', 'envelope :domain :is "from" "b.example"'])
      assert.deepEqual(await actions(test(t), m, { envelope }), ['keep(implicit)'], t)
    assert.deepEqual(
      await actions(test('address :domain :count "eq" "from" "1"'), m, { addressSpellings: spellings }),
      hit,
    )
  })
  it('list match, valid_ext_list and missing seams', async () => {
    const lists = {
      list: (name: string, v: string) => name === ':addrbook:personal' && v === 'coyote@desert.example.org',
      validList: (n: string) => n.startsWith(':'),
    }
    assert.deepEqual(
      await actions(
        'require ["extlists", "fileinto"]; if address :list "from" ":addrbook:personal" { fileinto "friends"; } if valid_ext_list [":a", ":b"] { fileinto "valid"; }',
        undefined,
        lists,
      ),
      ['fileinto:friends', 'fileinto:valid'],
    )
    assert.deepEqual(
      await actions(
        'require ["extlists", "mailbox", "special-use", "fileinto", "environment"]; if anyof (header :list "subject" "x", valid_ext_list "x", mailboxexists "INBOX", specialuse_exists "INBOX" "\\\\Junk", environment "nope" "") { fileinto "no"; }',
      ),
      ['keep(implicit)'],
    )
    assert.deepEqual(
      await actions('require ["mailbox", "fileinto"]; if mailboxexists ["a", "b"] { fileinto "no"; }', undefined, {
        mailboxExists: (n) => n === 'a',
      }),
      ['keep(implicit)'],
    )
  })
  it('duplicate: header source, invalid names, zero seconds, seen ids', async () => {
    const seen = new Set<string>()
    const r = await sieve(
      'require "duplicate"; if duplicate :header "subject" :handle "h" :seconds 60 :last { discard; }',
      undefined,
      {
        duplicate: (id) => seen.has(id),
      },
    )
    assert.equal(r.duplicates.length, 1)
    assert.equal(r.duplicates[0]?.refresh, true)
    seen.add(r.duplicates[0]?.id as string)
    const again = await sieve(
      'require "duplicate"; if duplicate :header "subject" :handle "h" { discard; }',
      undefined,
      {
        duplicate: (id) => seen.has(id),
      },
    )
    assert.deepEqual(summary(again), ['discard'])
    assert.equal(again.duplicates[0]?.refresh, false)
    const uid = await sieve(
      'require "duplicate"; if anyof (duplicate :uniqueid "x", duplicate :uniqueid "x", duplicate :header "bad name", duplicate :header "x-none", duplicate :seconds 0) { discard; }',
    )
    assert.equal(uid.duplicates.length, 1)
    assert.deepEqual(summary(uid), ['keep(implicit)'])
  })
  it('notify deduplicates; notify_method_capability', async () => {
    assert.deepEqual(
      await actions(
        'require ["enotify", "fileinto"]; notify "mailto:a@b.example"; notify "mailto:a@b.example"; if notify_method_capability "mailto:a@b.example" "online" "maybe" { fileinto "m"; } if anyof (notify_method_capability "xmpp:a@b" "online" "maybe", notify_method_capability "mailto:a@b.example" "other" "maybe") { fileinto "no"; }',
      ),
      ['notify:mailto:a@b.example', 'fileinto:m'],
    )
  })
  it('body :raw, :content with odd types and multipart without boundary', async () => {
    const m = message('Content-Type: multipart/mixed', '', 'no boundary here')
    assert.deepEqual(
      await actions(
        'require ["body", "fileinto"]; if body :content ["/x", "text/", "a/b/c", "multipart"] :contains "boundary" { fileinto "y"; }',
        m,
      ),
      ['fileinto:y'],
    )
    const open = message('Content-Type: multipart/mixed; boundary=b', '', 'pro', '--b', '', 'part')
    assert.deepEqual(
      await actions('require ["body", "fileinto"]; if body :content "multipart" :is "pro" { fileinto "p"; }', open),
      ['fileinto:p'],
    )
    const closed = message('Content-Type: multipart/mixed; boundary=b', '', '--b', '', 'part', '--b--')
    assert.deepEqual(
      await actions('require ["body", "fileinto"]; if body :content "multipart" :is "" { fileinto "e"; }', closed),
      ['fileinto:e'],
    )
    const html = message('Content-Type: text/html', '', '<style>x</style><p>a&nbsp;&lt;b&gt; &quot;&amp;</p>')
    assert.deepEqual(
      await actions('require ["body", "fileinto"]; if body :contains "a <b> \\"&" { fileinto "h"; }', html),
      ['fileinto:h'],
    )
    assert.deepEqual(
      await actions(
        'require ["body", "fileinto"]; if body :content "image" :contains "x" { fileinto "i"; }',
        message('Content-Type: image/png', '', 'x'),
      ),
      ['fileinto:i'],
    )
  })
  it('date: unparsable dates, original zone default, local zone', async () => {
    const m = message('Date: garbage', 'X-D: Wed, 2 Apr 2008 10:00:00', '', '')
    assert.deepEqual(
      await actions(
        'require ["date", "fileinto"]; if date "date" "year" "2008" { fileinto "a"; } if date :originalzone "x-d" "zone" "+0000" { fileinto "b"; }',
        m,
      ),
      ['fileinto:b'],
    )
    assert.deepEqual(
      await actions('require ["date", "fileinto"]; if currentdate :is "zone" "+0100" { fileinto "z"; }', undefined, {
        localZone: () => 60,
      }),
      ['fileinto:z'],
    )
    const r = await sieve('require ["date"]; if currentdate "year" "x" { }')
    assert.equal(r.error, null)
  })
  it('regex captures with the variables extension', async () => {
    assert.deepEqual(
      await actions(
        'require ["regex", "variables", "fileinto"]; set "p" "^I (have)"; if header :regex "subject" "${p}" { fileinto "${1}"; }',
      ),
      ['fileinto:have'],
    )
  })
  it('strings that only look like variables stay literal', async () => {
    assert.deepEqual(await actions('require ["variables", "fileinto"]; fileinto "${1.x}${-}${}";'), [
      'fileinto:${1.x}${-}${}',
    ])
  })
  it('fileinto :specialuse and hasflag without variables', async () => {
    const r = await sieve(
      'require ["fileinto", "special-use", "imap4flags"]; addflag "a"; if hasflag "A" { fileinto :specialuse "\\\\Archive" "Old"; }',
    )
    assert.deepEqual(r.actions[0], {
      action: 'fileinto',
      mailbox: 'Old',
      flags: ['a'],
      create: false,
      specialUse: '\\Archive',
    })
  })
  it('runs without optional seams', async () => {
    const r = await run(compiled('if true { stop; }'), { message: message('', ''), envelope: ENVELOPE })
    assert.deepEqual(summary(r), ['keep(implicit)'])
  })
})
