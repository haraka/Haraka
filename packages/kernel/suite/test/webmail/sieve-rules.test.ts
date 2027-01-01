import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setLocale } from 'haraka/i18n'
import { compile, run, SieveMessage } from '../../../../protocols/sieve/src/index.ts'
import { type Rule, emptyRule, generate, MARKER, movesInto, parse, quote } from '../../src/webmail/sieve-rules.ts'

const RULES: Rule[] = [
  {
    name: 'Invoices "quoted" \\ name',
    enabled: true,
    match: 'all',
    conditions: [
      { kind: 'header', field: 'subject', op: 'contains', value: 'invoice "2026"' },
      { kind: 'header', field: 'from', op: 'is', value: 'billing@example.com' },
    ],
    actions: [{ kind: 'move', mailbox: 'Finance/Invoices' }, { kind: 'read' }, { kind: 'flag' }],
    stop: true,
  },
  {
    name: 'Big or attached',
    enabled: true,
    match: 'any',
    conditions: [{ kind: 'size', op: 'over', kb: 1024 }, { kind: 'attachment' }],
    actions: [{ kind: 'redirect', address: 'archive@example.org', copy: true }, { kind: 'flag' }],
    stop: false,
  },
  {
    name: 'Off',
    enabled: false,
    match: 'all',
    conditions: [{ kind: 'header', field: 'to', op: 'contains', value: 'list@' }],
    actions: [{ kind: 'discard' }],
    stop: false,
  },
  {
    name: 'Tiny',
    enabled: true,
    match: 'all',
    conditions: [{ kind: 'size', op: 'under', kb: 1.7 }],
    actions: [],
    stop: false,
  },
  {
    name: 'Always',
    enabled: true,
    match: 'all',
    conditions: [],
    actions: [{ kind: 'redirect', address: 'x@y.example', copy: false }, { kind: 'discard' }],
    stop: false,
  },
]

const message = (...lines: string[]) => new SieveMessage(new TextEncoder().encode(lines.join('\r\n')))

async function actions(script: string, m: SieveMessage): Promise<string[]> {
  const c = compile(script)
  if (!c.ok) assert.fail(c.error.message)
  const r = await run(c.script, { message: m, envelope: { from: 'a@b.example', to: 'me@example.com' } })
  assert.equal(r.error, null)
  return r.actions.map((a) =>
    a.action === 'fileinto'
      ? `fileinto:${a.mailbox}[${a.flags.join(' ')}]`
      : a.action === 'redirect'
        ? `redirect:${a.address}${a.copy ? '(copy)' : ''}`
        : a.action === 'keep'
          ? `keep[${a.flags.join(' ')}]`
          : a.action,
  )
}

test('generated scripts compile and read back to the same rules', () => {
  const script = generate(RULES)
  assert.ok(script.startsWith(`${MARKER}\n`))
  assert.match(script, /require \["fileinto", "mailbox", "imap4flags", "copy", "body"\];/)
  assert.ok(compile(script).ok, 'the server would accept it')
  assert.deepEqual(parse(script), RULES)
  assert.deepEqual(parse(generate([])), [])
  assert.ok(compile(generate([])).ok)
})

test('the generated Sieve does what the rules say', async () => {
  const script = generate(RULES)
  assert.deepEqual(
    await actions(script, message('From: billing@example.com', 'Subject: Your invoice "2026"', '', 'x')),
    ['fileinto:Finance/Invoices[\\Seen \\Flagged]'],
  )
  assert.deepEqual(
    await actions(
      script,
      message(
        'From: a@b.example',
        'Content-Type: multipart/mixed; boundary=b',
        '',
        '--b',
        'Content-Disposition: attachment; filename=a.pdf',
        '',
        'x',
        '--b--',
        '',
      ),
    ),
    ['redirect:archive@example.org(copy)', 'redirect:x@y.example', 'discard'],
  )
  assert.equal(quote('a"b\\c'), '"a\\"b\\\\c"')
})

test('custom headers round-trip and match header values', async () => {
  const rule: Rule = {
    ...emptyRule('Spam'),
    conditions: [
      { kind: 'header', field: 'custom', name: 'X-Haraka-Rspamd', op: 'contains', value: 'spam' },
      { kind: 'header', field: 'custom', name: 'X-Haraka-Karma', op: 'is', value: 'bad' },
    ],
    actions: [{ kind: 'discard' }],
  }
  const script = generate([rule])
  assert.match(script, /header :contains "X-Haraka-Rspamd" "spam"/)
  assert.match(script, /header :is "X-Haraka-Karma" "bad"/)
  assert.deepEqual(parse(script), [rule])
  assert.deepEqual(await actions(script, message('x-haraka-rspamd: probable spam', 'X-Haraka-Karma: bad', '', '')), [
    'discard',
  ])
  assert.deepEqual(await actions(script, message('X-Haraka-Rspamd: probable spam', '', '')), ['keep[]'])
  assert.deepEqual(await actions(script, message('X-Haraka-Rspamd: ham', 'X-Haraka-Karma: bad', '', '')), ['keep[]'])
  assert.deepEqual(await actions(script, message('X-Haraka-Rspamd: spam', 'X-Haraka-Karma: badly', '', '')), ['keep[]'])
})

test('custom header names must be valid RFC 5322 field names', () => {
  for (const name of ['', 'X Bad', 'X:Bad', 'X-Bad\nInjected', 'X-ü']) {
    const rule: Rule = {
      ...emptyRule('Header'),
      conditions: [{ kind: 'header', field: 'custom', name, op: 'is', value: 'x' }],
    }
    assert.equal(parse(generate([rule])), null, name)
  }
})

test('flags without a move apply to the keep', async () => {
  const script = generate([{ ...emptyRule('Mark'), conditions: [], actions: [{ kind: 'read' }], stop: true }])
  assert.deepEqual(await actions(script, message('From: x@y.example', '', '')), ['keep[\\Seen]'])
})

test('anything but an unchanged generated script opens in the raw editor', () => {
  const script = generate(RULES)
  assert.equal(parse('require "fileinto";\nfileinto "x";\n'), null)
  assert.equal(parse(script.replace('fileinto :create', 'fileinto')), null, 'a hand edit')
  assert.equal(parse(`${MARKER}\n# rule {not json\n`), null)
  assert.equal(parse(`${MARKER}\n# rule {"name":"x"}\n`), null)
  for (const bad of [
    { ...RULES[0], match: 'some' },
    { ...RULES[0], conditions: [{ kind: 'header', field: 'cc', op: 'is', value: 'x' }] },
    { ...RULES[0], conditions: [{ kind: 'size', op: 'about', kb: 1 }] },
    { ...RULES[0], conditions: [{ kind: 'nope' }] },
    { ...RULES[0], actions: [{ kind: 'move', mailbox: 3 }] },
    { ...RULES[0], actions: [{ kind: 'redirect', address: 'a@b', copy: 'yes' }] },
    { ...RULES[0], actions: [{ kind: 'explode' }] },
    null,
  ])
    assert.equal(parse(`${MARKER}\n# rule ${JSON.stringify(bad)}\n`), null, JSON.stringify(bad))
})

test('a new rule keeps the name its creator gave it', () => {
  const r = emptyRule('Règle 1')
  assert.equal(r.name, 'Règle 1')
  assert.deepEqual(parse(generate([r])), [r])
})

test('the script reads the same in every app language, so a language change never turns it into a raw one', () => {
  const english = generate(RULES)
  setLocale('fr-CA')
  try {
    assert.equal(generate(RULES), english)
    assert.deepEqual(parse(english), RULES)
  } finally {
    setLocale('en')
  }
})

test('a rule that moves into a path that is not allowed is found, unless it is off', () => {
  const rule = (enabled: boolean): Rule => ({
    ...emptyRule('r'),
    enabled,
    actions: [{ kind: 'move', mailbox: 'Snoozed' }],
  })
  const blocked = new Set(['Snoozed', 'Later'])
  assert.equal(movesInto(rule(true), blocked), true)
  assert.equal(movesInto(rule(false), blocked), false)
  assert.equal(movesInto({ ...rule(true), actions: [{ kind: 'move', mailbox: 'Work' }] }, blocked), false)
})
