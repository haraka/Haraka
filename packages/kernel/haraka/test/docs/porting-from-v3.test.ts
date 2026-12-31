import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { createServer, definePlugin } from 'haraka'
import { tmpDir, writeTree } from '../../../../../test/support/tmp.ts'
import { recordSink } from '../support.ts'
import authSession from './porting-from-v3/native/auth_session.ts'
import caps, * as capsNative from './porting-from-v3/native/caps.ts'
import configPair from './porting-from-v3/native/config_pair.ts'
import decide from './porting-from-v3/native/decide.ts'
import headersUnsafe from './porting-from-v3/native/headers_unsafe.ts'
import headersEdit from './porting-from-v3/native/headers_edit.ts'
import logging from './porting-from-v3/native/logging.ts'
import members, { recorded } from './porting-from-v3/native/members.ts'
import pipe from './porting-from-v3/native/pipe.ts'
import afterReply, { answered } from './porting-from-v3/native/after_reply.ts'
import relay, * as relayNative from './porting-from-v3/native/relay.ts'
import * as shared from './porting-from-v3/native/shared_service.ts'
import stripTag from './porting-from-v3/native/strip_tag.ts'
import trapAddressFixed, * as trapAddress from './porting-from-v3/native/trap_address.ts'
import trapHeadersFixed, * as trapHeaders from './porting-from-v3/native/trap_headers.ts'
import * as trapNotes from './porting-from-v3/native/trap_notes.ts'
import trapRejectFixed, * as trapReject from './porting-from-v3/native/trap_reject.ts'
import * as trapResults from './porting-from-v3/native/trap_results.ts'
import trapThisFixed, * as trapThis from './porting-from-v3/native/trap_this.ts'
import trapThrowFixed, * as trapThrow from './porting-from-v3/native/trap_throw.ts'

const example = path.join(import.meta.dirname, 'porting-from-v3')
const text = (chunk: Uint8Array) => Buffer.from(chunk).toString()

/** Takes every message instead of the queue, and keeps the header names and recipients of the last one. */
const queued: { headers: string[]; rcpts: string[] } = { headers: [], rcpts: [] }
const capture = definePlugin({
  name: 'capture',
  hooks: {
    queue(ctx) {
      queued.headers = ctx.headers.fields().map((f) => f.name)
      queued.rcpts = ctx.txn.rcpts.map((r) => r.address.address)
      return { id: 'q' }
    },
  },
})

/** What a plugin line of config/plugins can name: v3 plugins by file, native ones by value. */
interface Install {
  /** config/plugins lines: v3 plugin names (from v3/) and native plugin names, in order. */
  plugins: string[]
  native?: ReturnType<typeof definePlugin>[]
  /** Extra v3 plugin files, name to source. */
  v3Source?: Record<string, string>
  config?: Record<string, string>
  smtp?: string
  log?: ReturnType<typeof recordSink>
}

/** One server whose plugins/ holds the v3 files the config/plugins lines name; returns the SMTP replies. */
async function talk(install: Install, script: readonly string[]): Promise<string[]> {
  const root = tmpDir('porting-from-v3')
  fs.mkdirSync(path.join(root, 'plugins'))
  for (const line of install.plugins) {
    const name = line.split(' ')[0] as string
    if (install.native?.some((p) => p.name === name)) continue
    if (fs.existsSync(path.join(example, 'v3', `${name}.js`)))
      fs.copyFileSync(path.join(example, 'v3', `${name}.js`), path.join(root, 'plugins', `${name}.js`))
  }
  writeTree(root, {
    ...Object.fromEntries(
      Object.entries(install.v3Source ?? {}).map(([name, source]) => [`plugins/${name}.js`, source]),
    ),
    'config/me': 'mx.test\n',
    'config/services': 'smtp\n',
    'config/smtp.ini':
      install.smtp ?? '[main]\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    'config/http.ini': '[main]\nenabled=false\n',
    'config/log.ini': `[main]\nlevel=${process.env.PORT_LOG ?? 'emerg'}\n`,
    'config/plugins': `${[...install.plugins, 'capture'].join('\n')}\n`,
    ...Object.fromEntries(Object.entries(install.config ?? {}).map(([name, body]) => [`config/${name}`, body])),
  })
  const server = await createServer({
    config: { dir: path.join(root, 'config'), watch: false },
    plugins: [...(install.native ?? []), capture],
    ...(install.log && { log: { sinks: [install.log], level: 'info' as const } }),
  })
  try {
    const conn = server.inject('mx')
    const replies = [text(await conn.read()).trim()]
    for (const line of script) {
      conn.write(`${line}\r\n`)
      replies.push(text(await conn.read()).trim())
    }
    await conn.end()
    return replies
  } finally {
    await server.close()
    delete process.env.HARAKA
    delete process.env.HARAKA_TEST_ROOT
  }
}

const envelope = ['EHLO client.test', 'MAIL FROM:<a@sender.test>', 'RCPT TO:<b@example.com>', 'DATA']
/** One message with these header lines; the last reply is the answer to the end of DATA. */
const mail = async (install: Install, headers: string[]) =>
  (await talk(install, [...envelope, `${[...headers, '', 'body', '.'].join('\r\n')}`])).at(-1)

describe('the silent traps', () => {
  it('a throw is a 451: on the legacy stage as on the native one, and on_error continue goes on', async () => {
    assert.match((await mail({ plugins: ['trap_throw'] }, ['Subject: hi'])) ?? '', /^451 4\.3\.0 /)
    assert.match(
      (await mail({ plugins: ['trap_throw'], native: [trapThrow.naive] }, ['Subject: hi'])) ?? '',
      /^451 4\.3\.0 /,
    )
    assert.match((await mail({ plugins: ['trap_throw on_error=continue'] }, ['Subject: hi'])) ?? '', /^250 /)
    assert.match((await mail({ plugins: ['trap_throw'], native: [trapThrowFixed] }, ['Subject: hi'])) ?? '', /^250 /)
  })
  it('a reject that is not returned accepts the mail', async () => {
    const lottery = ['Subject: lottery']
    assert.match((await mail({ plugins: ['trap_reject'] }, lottery)) ?? '', /^550 5\.7\.1 No lottery/)
    assert.match((await mail({ plugins: ['trap_reject'], native: [trapReject.naive] }, lottery)) ?? '', /^250 /)
    assert.match(
      (await mail({ plugins: ['trap_reject'], native: [trapRejectFixed] }, lottery)) ?? '',
      /^550 5\.7\.1 No lottery/,
    )
  })
})

const ok = /^250 /
const refused = (text: string) => new RegExp(`^550 5\\.7\\.1 ${text}`)

describe('more silent traps', () => {
  const lottery = ['Subject: Lottery']
  it('headers.get is an array: a line-by-line port is a 451 for every message', async () => {
    assert.match((await mail({ plugins: ['trap_headers'] }, lottery)) ?? '', refused('No lottery'))
    assert.match((await mail({ plugins: ['trap_headers'] }, ['X-A: 1'])) ?? '', ok)
    assert.match(
      (await mail({ plugins: ['trap_headers'], native: [trapHeaders.naive] }, lottery)) ?? '',
      /^451 4\.3\.0 /,
    )
    assert.match(
      (await mail({ plugins: ['trap_headers'], native: [trapHeaders.naive] }, ['Subject: hi'])) ?? '',
      /^451 4\.3\.0 /,
    )
    assert.match(
      (await mail({ plugins: ['trap_headers'], native: [trapHeadersFixed] }, lottery)) ?? '',
      refused('No lottery'),
    )
    assert.match((await mail({ plugins: ['trap_headers'], native: [trapHeadersFixed] }, ['X-A: 1'])) ?? '', ok)
  })

  it('ctx.results is the message; the connection results are ctx.session.results', async () => {
    const twice = [...envelope.slice(0, 3), 'RSET', 'MAIL FROM:<a@sender.test>']
    const secondMail = async (install: Install) => (await talk(install, twice)).at(-1)
    assert.match(
      (await secondMail({ plugins: ['trap_results_set', 'trap_results_get'] })) ?? '',
      refused('seen before'),
    )
    assert.match(
      (await secondMail({
        plugins: ['trap_results_get', 'trap_results_set'],
        native: [trapResults.get, trapResults.naiveSet],
      })) ?? '',
      /^250 /,
    )
    assert.match(
      (await secondMail({
        plugins: ['trap_results_get', 'trap_results_set'],
        native: [trapResults.get, trapResults.fixedSet],
      })) ?? '',
      refused('seen before'),
    )
  })

  it('a note name is unchecked: a typo reads undefined, a typed key is shared with v3', async () => {
    const rcpt = (install: Install) => talk(install, envelope.slice(0, 3)).then((r) => r.at(-1))
    assert.match((await rcpt({ plugins: ['notes_set', 'notes_get'] })) ?? '', refused('Already greeted'))
    assert.match((await rcpt({ plugins: ['notes_set', 'notes_get'], native: [trapNotes.typo] })) ?? '', ok)
    assert.match(
      (await rcpt({ plugins: ['notes_set', 'notes_get'], native: [trapNotes.byName] })) ?? '',
      refused('Already greeted'),
    )
    assert.match(
      (await rcpt({ plugins: ['notes_set', 'notes_get'], native: [trapNotes.typedSet, trapNotes.typedGet] })) ?? '',
      refused('Already greeted'),
    )
    assert.match(
      (await rcpt({ plugins: ['notes_set', 'notes_get'], native: [trapNotes.typedGet] })) ?? '',
      refused('Already greeted'),
    )
    assert.match(
      (await rcpt({ plugins: ['notes_set', 'notes_get'], native: [trapNotes.typedSet] })) ?? '',
      refused('Already greeted'),
    )
  })

  it('rcpt.address is an Address: comparing it with a string never matches', async () => {
    const rcpt = (install: Install) =>
      talk(install, ['EHLO client.test', 'MAIL FROM:<a@sender.test>', 'RCPT TO:<blocked@example.com>']).then((r) =>
        r.at(-1),
      )
    assert.match((await rcpt({ plugins: ['trap_address'] })) ?? '', refused('Blocked'))
    assert.match((await rcpt({ plugins: ['trap_address'], native: [trapAddress.naive] })) ?? '', ok)
    assert.match((await rcpt({ plugins: ['trap_address'], native: [trapAddressFixed] })) ?? '', refused('Blocked'))
  })

  it('there is no this: module-level variables hold what a plugin keeps', async () => {
    const twice = [...envelope.slice(0, 3), 'RSET', 'MAIL FROM:<a@sender.test>']
    const second = (install: Install) => talk(install, twice).then((r) => r.at(-1))
    assert.match((await second({ plugins: ['trap_this'] })) ?? '', refused('Seen before'))
    assert.match((await second({ plugins: ['trap_this'], native: [trapThis.naive] })) ?? '', /^451 4\.3\.0 /)
    assert.match((await second({ plugins: ['trap_this'], native: [trapThisFixed] })) ?? '', refused('Seen before'))
  })
})

const bodyOf = (reply: string | undefined) => JSON.parse((reply ?? '').replace(/^550 5\.7\.1 /, ''))
const last = (replies: string[]) => replies.at(-1) ?? ''
/** Servers of one process share the install root of the first, so they run one after the other. */
const inOrder = async <T>(jobs: (() => Promise<T>)[]) => {
  const out: T[] = []
  for (const job of jobs) out.push(await job())
  return out
}
const named = (names: string[]) => names.filter((n) => n === 'Subject' || n.startsWith('X-'))

describe('the decisions', () => {
  const rcpt = (user: string, install: Install) =>
    talk(install, ['EHLO client.test', 'MAIL FROM:<a@sender.test>', `RCPT TO:<${user}@example.com>`, 'NOOP']).then(
      (r) => r.slice(3),
    )

  it('give the same reply as the v3 verdicts, and the same disconnects', async () => {
    const v3 = { plugins: ['decide'] }
    const native = { plugins: ['decide'], native: [decide] }
    for (const user of ['deny', 'soft', 'bye', 'softbye', 'ok', 'other']) {
      assert.deepEqual(await rcpt(user, native), await rcpt(user, v3), user)
    }
    assert.deepEqual(await rcpt('deny', v3), ['550 5.7.1 No', '250 2.0.0 OK'])
    assert.deepEqual(await rcpt('soft', v3), ['450 4.7.1 Later', '250 2.0.0 OK'])
    assert.deepEqual(await rcpt('bye', v3), ['550 5.7.1 Goodbye', ''])
    assert.deepEqual(await rcpt('softbye', v3), ['421 4.7.1 Back later', ''])
  })

  const hooks: Record<string, { script: readonly string[]; at: number }> = {
    connect: { script: [], at: 0 },
    mail: { script: envelope, at: 2 },
    rcpt: { script: envelope, at: 3 },
    data: { script: envelope, at: 4 },
    data_post: { script: envelope, at: 5 },
    queue: { script: envelope, at: 5 },
  }
  const body = ['Subject: x', '', 'body', '.'].join('\r\n')
  const wire = async (hook: string, verdict: string) => {
    const { script, at } = hooks[hook] as (typeof hooks)[string]
    const replies = await talk(
      { plugins: ['deny_at'], v3Source: { deny_at: `exports.hook_${hook} = (next) => next(${verdict}, 'No')\n` } },
      at === 5 ? [...script, body] : script,
    )
    // the queue hooks end their reply in the transaction id
    return (replies[at] ?? '').replace(/ No( \(\S+\))?$/, '')
  }

  it('v3 DENY is 550 5.7.1; connect and DATA answer 554', async () => {
    assert.deepEqual(await inOrder(Object.keys(hooks).map((hook) => () => wire(hook, 'DENY'))), [
      '554',
      '550 5.7.1',
      '550 5.7.1',
      '554 5.7.1',
      '550 5.7.1',
      '550 5.7.1',
    ])
  })
  it('v3 DENYSOFT is 450 4.7.1; connect answers 421, DATA 451, queue 450 4.3.0', async () => {
    assert.deepEqual(await inOrder(Object.keys(hooks).map((hook) => () => wire(hook, 'DENYSOFT'))), [
      '421',
      '450 4.7.1',
      '450 4.7.1',
      '451 4.7.1',
      '450 4.7.1',
      '450 4.3.0',
    ])
  })
})

describe('the member table', () => {
  it('has the same value on both sides, apart from the header rows', async () => {
    const reply = await mail({ plugins: ['seed', 'members_v3', 'members'], native: [members] }, [
      'Subject: =?UTF-8?Q?caf=C3=A9?=',
      'X-A: 1',
      'X-A: 2',
    ])
    assert.match(reply ?? '', /^250 /)
    const { v3, native } = recorded as { v3: Record<string, unknown>; native: Record<string, unknown> }
    const { 'header.get': v3Get, 'header.get_all': v3All, ...v3Rest } = v3
    const { 'header.get': nativeFirst, 'header.get_all': nativeAll, ...nativeRest } = native
    assert.deepEqual(nativeRest, v3Rest)
    assert.deepEqual([v3Get, v3All], ['1\n\n2\n', ['1\n', '2\n']])
    assert.deepEqual([nativeFirst, nativeAll], ['1', ['1', '2']])
  })
})

describe('the member groups', () => {
  it('headers: add appends, prepend inserts at the top, v3 header.add inserts at the top', async () => {
    await mail({ plugins: ['headers_edit'], native: [headersEdit] }, ['Subject: x', 'X-Old: 1'])
    assert.deepEqual(named(queued.headers), ['X-Top', 'Subject', 'X-End'])
    await mail({ plugins: ['headers_edit'] }, ['Subject: x', 'X-Old: 1'])
    assert.deepEqual(named(queued.headers), ['X-Header-Add', 'X-Top', 'Subject', 'X-End'])
  })

  it('headers: a name that is not a field name is a crash', async () => {
    assert.match(
      (await mail({ plugins: ['headers_unsafe'], native: [headersUnsafe] }, ['Subject: x'])) ?? '',
      /^451 4\.3\.0 /,
    )
  })

  it('recipients are replaced through the envelope', async () => {
    const send = (install: Install) =>
      talk(install, [
        'EHLO client.test',
        'MAIL FROM:<a@sender.test>',
        'RCPT TO:<b+tag@example.com>',
        'DATA',
        'Subject: x\r\n\r\nx\r\n.',
      ])
    await send({ plugins: ['strip_tag'] })
    assert.deepEqual(queued.rcpts, ['b@example.com'])
    queued.rcpts = []
    await send({ plugins: ['strip_tag'], native: [stripTag] })
    assert.deepEqual(queued.rcpts, ['b@example.com'])
  })

  it('relaying is set with setRelaying; assigning it is a crash', async () => {
    const relayed = (install: Install) =>
      talk(install, ['EHLO client.test', 'MAIL FROM:<a@sender.test>', 'RCPT TO:<x@elsewhere.test>']).then(last)
    assert.match(await relayed({ plugins: [] }), /^550 /)
    assert.match(await relayed({ plugins: ['relay'] }), /^250 /)
    assert.match(await relayed({ plugins: ['relay'], native: [relay] }), /^250 /)
    assert.match((await talk({ plugins: ['relay'], native: [relayNative.assigned] }, []))[0] ?? '', /^421 /)
  })

  it('capabilities are returned as a new list', async () => {
    const ehlo = (install: Install) => talk(install, ['EHLO client.test']).then(last)
    assert.match(await ehlo({ plugins: ['caps'] }), /\n250[- ]X-CUSTOM/)
    assert.match(await ehlo({ plugins: ['caps'], native: [caps] }), /\n250[- ]X-CUSTOM/)
    assert.match(await ehlo({ plugins: ['caps'], native: [caps] }), /\n250[- ]PIPELINING/)
    assert.doesNotMatch(await ehlo({ plugins: ['caps'], native: [capsNative.short] }), /PIPELINING/)
  })

  it('auth: the login is in session.auth, and still in the notes v3 plugins read', async () => {
    const config = {
      'auth.ini': '[main]\nplaintext_without_tls=true\n',
      'auth_flat_file.ini': '[core]\nmethods=PLAIN,LOGIN\n[users]\nalice@example.com=Tr0ub4dor\n',
    }
    const login = (install: Install) =>
      talk({ ...install, config }, [
        'EHLO client.test',
        `AUTH PLAIN ${Buffer.from('\0alice@example.com\0Tr0ub4dor').toString('base64')}`,
        'MAIL FROM:<alice@example.com>',
      ]).then(last)
    const v3 = bodyOf(await login({ plugins: ['auth/flat_file', 'auth_notes'] }))
    const native = bodyOf(await login({ plugins: ['auth/flat_file', 'auth_session'], native: [authSession] }))
    assert.deepEqual(v3, ['alice@example.com', 'PLAIN'])
    assert.deepEqual(native, v3)
  })

  it('log: ctx.log.info takes a message and fields', async () => {
    const log = recordSink()
    await talk({ plugins: ['logging'], log }, [])
    await talk({ plugins: ['logging'], native: [logging], log }, [])
    const lines = log.records.filter((r) => /checked$/.test(r.msg))
    assert.deepEqual(
      lines.slice(0, 2).map((r) => r.msg.replace(/\[[0-9A-F-]+\] /, '')),
      ['[INFO] [logging] checked', '[WARN] [logging] checked'],
    )
    const [native] = lines.slice(2)
    assert.deepEqual([native?.origin, native?.msg, native?.fields], ['logging', 'checked', { listener: 'mx' }])
  })

  it('pipe: Readable.fromWeb(body.stream()) is the v3 message_stream.pipe', async () => {
    const send = (install: Install) => mail(install, ['Subject: x', 'X-A: 1']).then(bodyOf)
    const v3 = await send({ plugins: ['pipe'] })
    assert.equal(v3, 'body\n')
    assert.equal(await send({ plugins: ['pipe'], native: [pipe] }), v3)
  })

  it('after the reply: queue_ok runs once the message is queued; a refused message has none', async () => {
    answered.length = 0
    await mail({ plugins: ['after_reply'], native: [afterReply] }, ['Subject: x', 'X-Spam: 1'])
    assert.deepEqual(answered, [])
    await mail({ plugins: ['after_reply'], native: [afterReply] }, ['Subject: x'])
    assert.equal(answered.length, 1)
    assert.match(answered[0] ?? '', /^q Message Queued \(/)
  })
})

describe('config', () => {
  it('v3 config.get and the native spec read the same files', async () => {
    const config = {
      'config_pair.ini': '[main]\nenabled=false\nstrict=true\nmax=5\nwords=a, b\n[routes]\nx.test=1.2.3.4\n',
      'config_pair.excludes': '# comment\nfirst\n\nsecond\n',
      'config_pair.banner': 'hello\n',
    }
    const show = (install: Install) =>
      talk({ ...install, config }, ['EHLO client.test', 'MAIL FROM:<a@sender.test>']).then((r) => bodyOf(last(r)))
    const v3 = await show({ plugins: ['config_pair'] })
    const native = await show({ plugins: ['config_pair'], native: [configPair] })
    assert.deepEqual(
      { ...native, main: { ...native.main, words: ['a', 'b'] } },
      { ...v3, main: { ...v3.main, words: ['a', 'b'] } },
    )
    assert.equal(v3.main.words, 'a, b')
  })
})

describe('a value shared between plugins', () => {
  it('server.notes on the legacy stage; a service ref on the native one', async () => {
    const twice = ['EHLO client.test', 'MAIL FROM:<a@sender.test>', 'RSET', 'MAIL FROM:<a@sender.test>']
    assert.deepEqual(
      (await talk({ plugins: ['shared_notes'] }, twice)).filter((r) => /^550/.test(r)),
      ['550 5.7.1 message 1', '550 5.7.1 message 2'],
    )
    assert.deepEqual(
      (await talk({ plugins: ['counter', 'counted'], native: [shared.provider, shared.consumer] }, twice)).filter((r) =>
        /^550/.test(r),
      ),
      ['550 5.7.1 message 1', '550 5.7.1 message 2'],
    )
  })
})

describe('the page', () => {
  const read = (dir: string): string[] =>
    fs.readdirSync(path.join(example, dir)).map((name) => fs.readFileSync(path.join(example, dir, name), 'utf8'))
  const sources = [...read('v3'), ...read('native')]
  const raw = sources.join('\n')
  const lines = (code: string) =>
    code
      .split('\n')
      .map((l) => l.trim())
      .join('\n')
  const flat = lines(raw)
  const page = fs.readFileSync(
    path.join(example, '..', '..', '..', '..', '..', '..', 'docs', 'guide', 'plugins', 'porting-from-v3.md'),
    'utf8',
  )

  it('shows only code that exists in the example files', () => {
    const blocks = [...page.matchAll(/^ *```(\w+)\n([\s\S]*?)\n *```$/gm)].map((m) => ({
      lang: m[1],
      code: m[2] as string,
    }))
    assert.ok(blocks.length > 20)
    for (const { lang, code } of blocks) {
      assert.ok(['ts', 'js'].includes(lang as string), `unexpected block language ${lang}`)
      assert.ok(flat.includes(lines(code)), `no example file holds:\n${code}`)
    }
  })

  it('names in its tables only expressions that the example files run', () => {
    const rows = [...page.matchAll(/^\| `.*$/gm)].map((m) => m[0])
    assert.ok(rows.length > 30)
    for (const row of rows) {
      const [, v3, native] = row.split(/(?<!\\)\|/).map((c) => c.trim())
      for (const cell of [v3, native]) {
        const span = /^`(.*)`$/.exec(cell ?? '')?.[1]
        assert.ok(span !== undefined && raw.includes(span), `no example file runs ${cell}`)
      }
    }
  })
})
