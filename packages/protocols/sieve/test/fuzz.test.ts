// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Sieve scripts write variables as ${name}
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { compile, run, SieveMessage } from '../src/index.ts'

const MESSAGE = new SieveMessage(
  new TextEncoder().encode('From: a@b.example\r\nTo: c@d.example\r\nSubject: fuzz\r\nX-N: 3\r\n\r\nbody text\r\n'),
)
const ENVELOPE = { from: 'a@b.example', to: 'c@d.example' }

/** Pieces of real Sieve, so random sequences reach the compiler and interpreter, not only the lexer. */
const PIECES = [
  'require',
  '["fileinto","variables","imap4flags","relational","comparator-i;ascii-numeric","regex","body","date","index","editheader","include","duplicate","enotify","vacation","envelope","subaddress","copy","mailbox","reject","ihave","spamtest","encoded-character"]',
  ';',
  ' ',
  '\n',
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  ',',
  'if',
  'elsif',
  'else',
  'anyof',
  'allof',
  'not',
  'true',
  'false',
  'header',
  'address',
  'envelope',
  'exists',
  'size',
  'body',
  'string',
  'date',
  'currentdate',
  'hasflag',
  'duplicate',
  'keep',
  'discard',
  'stop',
  'fileinto',
  'redirect',
  'reject',
  'vacation',
  'set',
  'addflag',
  'setflag',
  'addheader',
  'deleteheader',
  'include',
  'return',
  'notify',
  'error',
  ':is',
  ':contains',
  ':matches',
  ':regex',
  ':count',
  ':value',
  ':over',
  ':under',
  ':index',
  ':last',
  ':comparator',
  ':days',
  ':copy',
  ':create',
  ':flags',
  ':lower',
  ':length',
  ':raw',
  ':text',
  ':content',
  '"subject"',
  '"x-n"',
  '"*"',
  '"?*"',
  '"${1}"',
  '"${a}"',
  '"gt"',
  '"i;ascii-numeric"',
  '"a@b.example"',
  '"(a|b)*c"',
  '"\\\\Seen"',
  '"year"',
  '"date"',
  '"mailto:x@y.example"',
  '"${hex:41}"',
  '1',
  '10K',
  'text:\nline\n.\n',
  '#c\n',
  '/*c*/',
  '"unterminated',
  '\\',
  '$',
  '0',
]

const script = fc.array(fc.constantFrom(...PIECES), { maxLength: 60 }).map((p) => p.join(' '))

test('compile never throws on arbitrary text', () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 400, unit: 'grapheme' }), (s) => {
      const r = compile(s)
      assert.equal(typeof r.ok, 'boolean')
    }),
    { numRuns: 3000 },
  )
})

test('compile and run never throw on Sieve-shaped input, and stay within the step budget', async () => {
  await fc.assert(
    fc.asyncProperty(script, async (s) => {
      const c = compile(s)
      if (!c.ok) {
        assert.ok(c.error.line >= 1)
        return
      }
      const r = await run(c.script, { message: MESSAGE, envelope: ENVELOPE, limits: { maxSteps: 5000 } })
      assert.ok(r.steps <= 5001)
      assert.ok(r.actions.length > 0 || r.error === null)
    }),
    { numRuns: 3000 },
  )
})

// A backtracking matcher would not finish these within the test timeout; RE2 answers in linear time.
test('pathological inputs end quickly', async () => {
  const deep = `${'if true {'.repeat(10_000)}`
  assert.equal(compile(deep).ok, false)
  const nots = `if ${'not '.repeat(10_000)} true {}`
  assert.equal(compile(nots).ok, false)
  const huge = `require "regex"; if header :regex "subject" "${'(a*)*'.repeat(50)}b" { discard; }`
  const c = compile(huge)
  if (c.ok) {
    const subject = 'a'.repeat(5000)
    const msg = new SieveMessage(new TextEncoder().encode(`Subject: ${subject}\r\n\r\n`))
    const kept = await run(c.script, { message: msg, envelope: ENVELOPE })
    assert.deepEqual(
      kept.actions.map((a) => a.action),
      ['keep'],
    )
  }
  const loop = compile(`require "variables"; ${'set "a" "${a}${a}"; '.repeat(40)}`)
  assert.ok(loop.ok)
  const r = await run(loop.script, { message: MESSAGE, envelope: ENVELOPE })
  assert.equal(r.error, null)
  const glob = compile(`if header :matches "subject" "${'*a'.repeat(200)}" { discard; }`)
  assert.ok(glob.ok)
  const msg = new SieveMessage(new TextEncoder().encode(`Subject: ${'a'.repeat(3000)}b\r\n\r\n`))
  const unmatched = await run(glob.script, { message: msg, envelope: ENVELOPE })
  assert.deepEqual(
    unmatched.actions.map((a) => a.action),
    ['keep'],
  )
})
