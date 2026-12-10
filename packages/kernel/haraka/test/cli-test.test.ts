import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { main } from '../src/cli.ts'
import { type TestRunReport, formatTestReport, runTestCli } from '../src/cli-runner.ts'

const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')

async function runCli(
  args: string[],
  stdin?: () => Promise<Buffer>,
): Promise<{ code: unknown; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await main(args, {
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    fetch: (...a) => fetch(...a),
    ...(stdin ? { stdin } : {}),
  })
  return { code, out: out.join(''), err: err.join('') }
}

describe('haraka -t / --test standalone plugin runner', () => {
  let root: string

  beforeEach(() => {
    fs.mkdirSync(work, { recursive: true })
    root = fs.mkdtempSync(path.join(work, 'cli-test-'))
    fs.mkdirSync(path.join(root, 'config'), { recursive: true })
    fs.mkdirSync(path.join(root, 'plugins'), { recursive: true })

    fs.writeFileSync(path.join(root, 'config', 'me'), 'mx.test\n')
    fs.writeFileSync(
      path.join(root, 'config', 'smtp.ini'),
      [
        '[main]',
        'nodes = 2',
        'host_list = example.com',
        '[headers]',
        'add_received = true',
        '[xclient]',
        'hosts = 127.0.0.1',
        '[listener:mx]',
        'host = 127.0.0.1',
        'port = 2525',
        'tls = starttls',
        'auth = required',
        '',
      ].join('\n'),
    )

    // Native v4 plugin inspecting IP, HELO/EHLO, envelope, relaying, notes, results, and headers
    fs.writeFileSync(
      path.join(root, 'plugins', 'native_inspect.ts'),
      `import { definePlugin, reject, tempfail } from 'haraka'

export default definePlugin({
  name: 'native_inspect',
  hooks: {
    connect(ctx) {
      ctx.session.notes.legacy.seen_ip = ctx.session.remote.ip
      ctx.results.add({ pass: \`ip=\${ctx.session.remote.ip}\`, relaying: ctx.session.relaying })
      if (ctx.session.remote.ip === '198.51.100.9') {
        return reject(554, '5.7.1', 'connect denied')
      }
      if (ctx.session.remote.ip === '198.51.100.10') {
        return tempfail(421, '4.7.0', 'connect tempfail', { disconnect: true })
      }
    },
    helo(ctx, host) {
      ctx.session.notes.legacy.hello_verb = 'HELO'
      ctx.session.notes.legacy.hello_host = host
      if (host === 'bad.helo') return reject(550, '5.7.1', 'bad helo')
    },
    ehlo(ctx, host) {
      ctx.session.notes.legacy.hello_verb = 'EHLO'
      ctx.session.notes.legacy.hello_host = host
      if (host === 'bad.ehlo') return reject(550, '5.7.1', 'bad ehlo')
    },
    mail(ctx, from) {
      ctx.txn.notes.legacy.sender = from.address
      ctx.txn.notes.legacy.was_relaying = ctx.txn.relaying
      if (from.address === 'blocked@evil.test') return reject(550, '5.7.1', 'blocked sender')
    },
    rcpt(ctx, rcpt) {
      if (rcpt.address.address === 'deny@example.com') return reject(550, '5.1.1', 'denied rcpt')
      if (rcpt.address.address === 'soft@example.com') return tempfail(450, '4.2.0', 'soft rcpt')
    },
    data(ctx) {
      if (ctx.txn.mailFrom?.address === 'nodata@test.com') return reject(554, '5.7.1', 'no data allowed')
    },
    data_post(ctx) {
      ctx.txn.headers.add('X-Tested-By', 'native_inspect')
      ctx.results.add({ pass: 'body_ok', rcpt_count: ctx.txn.rcpts.length })
      if (ctx.txn.headers.first('X-Reject-Post') === 'yes') {
        return reject(550, '5.7.1', 'rejected at data_post')
      }
      if (ctx.txn.headers.first('X-Crash-Post') === 'yes') {
        throw new Error('boom in data_post')
      }
    },
  },
})
`,
    )

    // Native v4 defineCheck plugin with findings + policy rule
    fs.writeFileSync(
      path.join(root, 'plugins', 'native_check.ts'),
      `import { defineCheck } from 'haraka'

export default defineCheck({
  name: 'native_check',
  phase: 'mail',
  needs: ['envelope.mailFrom'],
  defaults: {
    'verdict=bad': 'reject 550 5.7.1 check rejected sender',
  },
  run(_ctx, { mailFrom }) {
    return mailFrom.host === 'bad-check.test'
      ? { verdict: 'bad', host: mailFrom.host }
      : { verdict: 'good', host: mailFrom.host }
  },
})
`,
    )

    // Legacy v3 JS plugin
    fs.writeFileSync(
      path.join(root, 'plugins', 'legacy_tag.js'),
      `exports.register = function () {
  this.register_hook('mail', 'on_mail')
  this.register_hook('data_post', 'on_data_post')
}

exports.on_mail = function (next, connection, params) {
  const from = params[0]
  connection.transaction.notes.legacy_saw = from.address()
  connection.transaction.results.add(this, { pass: 'legacy_mail' })
  if (from.address() === 'legacy-deny@evil.test') {
    return next(DENY, 'denied by legacy_tag')
  }
  return next()
}

exports.on_data_post = function (next, connection) {
  connection.transaction.add_header('X-Legacy-Tag', 'present')
  return next()
}
`,
    )

    // Secondary plugin to test -t all and --skip-plugins
    fs.writeFileSync(
      path.join(root, 'plugins', 'second_note.ts'),
      `import { definePlugin } from 'haraka'

export default definePlugin({
  name: 'second_note',
  hooks: {
    mail(ctx) {
      ctx.txn.notes.legacy.second_ran = true
    },
  },
})
`,
    )

    fs.writeFileSync(
      path.join(root, 'config', 'plugins'),
      ['native_inspect', 'legacy_tag', '[listener:mx]', 'second_note on_error=continue timeout_ms=5000', ''].join('\n'),
    )
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('tests a native v4 plugin with --ip, --ehlo, --envfrom, --envrcpt, --set-relay and --json', async () => {
    const res = await runCli([
      '-t',
      'native_inspect',
      '-c',
      root,
      '--ip',
      '203.0.113.42',
      '--ehlo',
      'mail.sender.test',
      '--envfrom',
      'alice@sender.test',
      '--envrcpt',
      'bob@example.com,carol@example.com',
      '--envrcpt',
      'dave@example.com',
      '--set-relay',
      '--json',
    ])
    assert.equal(res.code, 0)
    const report = JSON.parse(res.out) as TestRunReport
    assert.equal(report.outcome, 'accepted')
    assert.deepEqual(report.plugins, ['native_inspect'])
    assert.equal(report.connection.ip, '203.0.113.42')
    assert.equal(report.connection.verb, 'EHLO')
    assert.equal(report.connection.helo, 'mail.sender.test')
    assert.equal(report.connection.relaying, true)
    assert.equal(report.envelope.from, 'alice@sender.test')
    assert.deepEqual(report.envelope.to, ['bob@example.com', 'carol@example.com', 'dave@example.com'])
    assert.equal(report.notes.session.seen_ip, '203.0.113.42')
    assert.equal(report.notes.session.hello_verb, 'EHLO')
    assert.equal(report.notes.session.hello_host, 'mail.sender.test')
    assert.equal(report.notes.transaction.sender, 'alice@sender.test')
    assert.equal(report.notes.transaction.was_relaying, true)
    assert.deepEqual((report.results.transaction.native_inspect as { rcpt_count: number }).rcpt_count, 3)
  })

  it('supports --helo (HELO verb) and human-readable text output', async () => {
    const res = await runCli(['-t', 'native_inspect', '-c', root, '--helo', 'old.client.test'])
    assert.equal(res.code, 0)
    assert.match(res.out, /Haraka plugin test: native_inspect/)
    assert.match(res.out, /HELO=old\.client\.test/)
    assert.match(res.out, /\[helo\] \(HELO old\.client\.test\) -> 250/)
    assert.match(res.out, /hook helo: native_inspect/)
    assert.match(res.out, /session\.hello_verb: "HELO"/)
    assert.match(res.out, /Result: ACCEPTED/)
  })

  it('tests a v3 legacy plugin (accept and reject)', async () => {
    const ok = await runCli([
      '--test',
      'legacy_tag',
      '--configs',
      root,
      '--envfrom',
      'user@good.test',
      '--dump-stream',
      '--showformat',
      'json',
    ])
    assert.equal(ok.code, 0)
    const report = JSON.parse(ok.out) as TestRunReport
    assert.equal(report.outcome, 'accepted')
    assert.equal(report.notes.transaction.legacy_saw, 'user@good.test')
    assert.match(report.stream ?? '', /X-Legacy-Tag: present/)

    const denied = await runCli([
      '-t',
      'legacy_tag',
      '-c',
      root,
      '--envfrom',
      'legacy-deny@evil.test',
      '--showformat',
      'text',
    ])
    assert.equal(denied.code, 0)
    assert.match(denied.out, /denied by legacy_tag/)
    assert.match(denied.out, /Result: REJECTED/)
  })

  it('tests a v4 defineCheck plugin and surfaces findings and policy decisions', async () => {
    const bad = await runCli(['-t', 'native_check', '-c', root, '--envfrom', 'x@bad-check.test', '--json'])
    assert.equal(bad.code, 0)
    const report = JSON.parse(bad.out) as TestRunReport
    assert.equal(report.outcome, 'rejected')
    const mailPhase = report.phases.find((p) => p.phase === 'mail')
    assert.ok(mailPhase)
    assert.equal(mailPhase.replyCode, 550)
    assert.ok(mailPhase.decisions.some((d) => d.plugin === 'native_check' && d.rule === 'verdict=bad'))

    // Text output also prints the policy rule
    const badText = await runCli(['-t', 'native_check', '-c', root, '--envfrom', 'x@bad-check.test'])
    assert.match(badText.out, /rule=verdict=bad/)
    assert.match(badText.out, /Result: REJECTED/)
  })

  it('runs -t all from config/plugins and honours --skip-plugins', async () => {
    const all = await runCli(['-t', 'all', '-c', root, '--json'])
    assert.equal(all.code, 0)
    const allReport = JSON.parse(all.out) as TestRunReport
    assert.deepEqual(allReport.plugins, ['native_inspect', 'legacy_tag', 'second_note'])
    assert.equal(allReport.notes.transaction.second_ran, true)
    assert.equal(allReport.notes.transaction.legacy_saw, 'test@example.com')

    const skipped = await runCli(['-t', 'all', '-c', root, '--skip-plugins', 'legacy_tag,second_note', '--json'])
    assert.equal(skipped.code, 0)
    const skippedReport = JSON.parse(skipped.out) as TestRunReport
    assert.deepEqual(skippedReport.plugins, ['native_inspect'])
    assert.equal(skippedReport.notes.transaction.second_ran, undefined)
    assert.equal(skippedReport.notes.transaction.legacy_saw, undefined)

    // --skip-plugins also filters explicit -t list
    const skippedExplicit = await runCli([
      '-t',
      'native_inspect,second_note',
      '-c',
      root,
      '--skip-plugins',
      'second_note',
      '--json',
    ])
    assert.equal(skippedExplicit.code, 0)
    assert.deepEqual((JSON.parse(skippedExplicit.out) as TestRunReport).plugins, ['native_inspect'])
  })

  it('reads --message from a file and stdin (-), and supports --dump-mime and --dump-stream', async () => {
    const eml = [
      'From: sender@example.test',
      'To: rcpt@example.com',
      'Subject: Multipart test',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="BOUND"',
      '',
      '--BOUND',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Hello from plain part.',
      '.leading dot line',
      '--BOUND',
      'Content-Type: text/html; charset=unknown-charset-xyz',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: inline',
      '',
      Buffer.from('<p>Hello HTML</p>').toString('base64'),
      '--BOUND',
      'Content-Type: message/rfc822',
      '',
      'From: inner@example.test',
      'Subject: Inner',
      '',
      'Inner body',
      '--BOUND--',
      '',
    ].join('\n')

    const msgPath = path.join(root, 'sample.eml')
    fs.writeFileSync(msgPath, eml, 'utf8')

    const fromFile = await runCli([
      '-t',
      'native_inspect',
      '-c',
      root,
      '--message',
      msgPath,
      '--dump-mime',
      '--dump-stream',
    ])
    assert.equal(fromFile.code, 0)
    assert.match(fromFile.out, /MIME structure:/)
    assert.match(fromFile.out, /multipart\/mixed/)
    assert.match(fromFile.out, /text\/plain; charset=utf-8/)
    assert.match(fromFile.out, /Hello from plain part\./)
    assert.match(fromFile.out, /\.leading dot line/)
    assert.match(fromFile.out, /<p>Hello HTML<\/p>/)
    assert.match(fromFile.out, /message\/rfc822/)
    assert.match(fromFile.out, /Inner body/)
    assert.match(fromFile.out, /STREAM:/)
    assert.match(fromFile.out, /X-Tested-By: native_inspect/)

    // Stdin message (`--message -`)
    const fromStdin = await runCli(
      ['-t', 'native_inspect', '-c', root, '--message', '-', '--dump-stream', '--json'],
      async () => Buffer.from('Subject: From Stdin\r\n\r\nBody from stdin\r\n'),
    )
    assert.equal(fromStdin.code, 0)
    const report = JSON.parse(fromStdin.out) as TestRunReport
    assert.equal(report.outcome, 'accepted')
    assert.match(report.stream ?? '', /Subject: From Stdin/)
    assert.match(report.stream ?? '', /Body from stdin/)

    // the generated message's Date has a numeric zone (RFC 5322 §3.3; GMT is obsolete, §4.3)
    const generated = await runCli(['-t', 'native_inspect', '-c', root, '--dump-stream', '--json'])
    const date = /^Date: (.*)\r$/m.exec((JSON.parse(generated.out) as TestRunReport).stream ?? '')?.[1] as string
    assert.match(date, /^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} [+-]\d{4}$/)
  })

  it('handles refusals at connect, helo, mail, rcpt, data, data_post, plugin crashes and --skip-deny', async () => {
    // connect reject (554) and tempfail disconnect (421)
    const cReject = await runCli(['-t', 'native_inspect', '-c', root, '--ip', '198.51.100.9', '--json'])
    assert.equal((JSON.parse(cReject.out) as TestRunReport).outcome, 'rejected')
    const cTemp = await runCli(['-t', 'native_inspect', '-c', root, '--ip', '198.51.100.10', '--json'])
    assert.equal((JSON.parse(cTemp.out) as TestRunReport).outcome, 'tempfailed')

    // helo / ehlo reject
    const hReject = await runCli(['-t', 'native_inspect', '-c', root, '--helo', 'bad.helo', '--json'])
    assert.equal((JSON.parse(hReject.out) as TestRunReport).outcome, 'rejected')
    const eReject = await runCli(['-t', 'native_inspect', '-c', root, '--ehlo', 'bad.ehlo', '--json'])
    assert.equal((JSON.parse(eReject.out) as TestRunReport).outcome, 'rejected')

    // rcpt reject & tempfail
    const rReject = await runCli(['-t', 'native_inspect', '-c', root, '--envrcpt', 'deny@example.com', '--json'])
    assert.equal((JSON.parse(rReject.out) as TestRunReport).outcome, 'rejected')
    const rTemp = await runCli(['-t', 'native_inspect', '-c', root, '--envrcpt', 'soft@example.com', '--json'])
    assert.equal((JSON.parse(rTemp.out) as TestRunReport).outcome, 'tempfailed')

    // data reject
    const dReject = await runCli(['-t', 'native_inspect', '-c', root, '--envfrom', 'nodata@test.com', '--json'])
    assert.equal((JSON.parse(dReject.out) as TestRunReport).outcome, 'rejected')

    // data_post reject
    const pReject = await runCli(['-t', 'native_inspect', '-c', root, '--message', '-', '--json'], async () =>
      Buffer.from('Subject: x\r\nX-Reject-Post: yes\r\n\r\nbody\r\n'),
    )
    assert.equal((JSON.parse(pReject.out) as TestRunReport).outcome, 'rejected')

    // plugin crash in data_post surfaces as tempfailed + recorded error
    const crash = await runCli(['-t', 'native_inspect', '-c', root, '--message', '-'], async () =>
      Buffer.from('Subject: x\r\nX-Crash-Post: yes\r\n\r\nbody\r\n'),
    )
    assert.equal(crash.code, 0)
    assert.match(crash.out, /error data_post: native_inspect: boom in data_post/)
    assert.match(crash.out, /Result: TEMPFAILED/)

    // --skip-deny overrides refusal so later phases still run
    const skipDeny = await runCli(['-t', 'native_inspect', '-c', root, '--envfrom', 'blocked@evil.test', '--skip-deny'])
    assert.equal(skipDeny.code, 0)
    assert.match(skipDeny.out, /\[skipped via --skip-deny\]/)
    assert.match(skipDeny.out, /Result: ACCEPTED/)
  })

  it('returns non-zero on fatal errors and invalid CLI arguments', async () => {
    // Missing message file -> exit 1
    const missingMsg = await runCli(['-t', 'native_inspect', '-c', root, '--message', path.join(root, 'nope.eml')])
    assert.equal(missingMsg.code, 1)
    assert.match(missingMsg.err, /unable to read message file/)

    // Missing plugin -> exit 1
    const missingPlugin = await runCli(['-t', 'does_not_exist_xyz', '-c', root])
    assert.equal(missingPlugin.code, 1)
    assert.match(missingPlugin.err, /not found/)

    // Invalid --showformat -> exit 2
    const badFmt = await runCli(['-t', 'native_inspect', '-c', root, '--showformat', 'xml'])
    assert.equal(badFmt.code, 2)
    assert.match(badFmt.err, /--showformat must be/)

    // --help -> exit 0
    const help = await runCli(['-t', 'native_inspect', '--help'])
    assert.equal(help.code, 0)
    assert.match(help.out, /usage: haraka -t/)

    // Bad flags / missing -t value -> exit 2
    const out: string[] = []
    const err: string[] = []
    const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t) }
    assert.equal(await runTestCli(['--unknown-flag'], io), 2)
    assert.equal(await runTestCli(['-c', root], io), 2)
    assert.match(err.join(''), /requires a plugin name/)

    // Bare directory without smtp.ini or config/ works with defaults
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-cli-test-bare-'))
    try {
      const bareAll = await runCli(['-t', 'all', '-c', bare])
      assert.equal(bareAll.code, 0)
      assert.match(bareAll.out, /Haraka plugin test: \(none\)/)
      assert.match(bareAll.out, /Result: ACCEPTED/)
    } finally {
      fs.rmSync(bare, { recursive: true, force: true })
    }

    // Preserves pre-existing HARAKA / HARAKA_TEST_ROOT env vars and handles rich legacy notes safely
    process.env.HARAKA = '/prev/haraka'
    process.env.HARAKA_TEST_ROOT = '/prev/test-root'
    try {
      fs.writeFileSync(
        path.join(root, 'config', 'smtp.ini'),
        '[main]\nhost_list[] = example.com\nhost_list[] = example.org\n[listener:mx]\nhost = 127.0.0.1\nport = 0\n',
      )
      fs.writeFileSync(
        path.join(root, 'plugins', 'rich_notes.js'),
        `exports.hook_mail = function (next, connection) {
  const cyc = { a: 1 }
  cyc.self = cyc
  connection.transaction.notes.cyc = cyc
  connection.transaction.notes.buf = Buffer.from('abc')
  connection.transaction.notes.when = new Date('2026-01-01T00:00:00Z')
  connection.transaction.notes.err = new Error('note-err')
  connection.transaction.notes.big = 42n
  connection.transaction.notes.fn = () => {}
  next()
}
`,
      )
      fs.writeFileSync(path.join(root, 'config', 'plugins'), '[server]\nrich_notes custom=1\n')
      const rich = await runCli(['-t', 'all', '-c', root, '--json', '--message', '-'], async () =>
        Buffer.from('Subject: no trailing newline\n\nhello'),
      )
      assert.equal(rich.code, 0)
      const report = JSON.parse(rich.out) as TestRunReport
      assert.equal(report.notes.transaction.buf, '<Buffer 3 bytes>')
      assert.equal(report.notes.transaction.when, '2026-01-01T00:00:00.000Z')
      assert.equal(report.notes.transaction.err, 'note-err')
      assert.equal(report.notes.transaction.big, '42')
      assert.deepEqual(report.notes.transaction.cyc, { a: 1, self: '[Circular]' })
      assert.equal(process.env.HARAKA, '/prev/haraka')
      assert.equal(process.env.HARAKA_TEST_ROOT, '/prev/test-root')
    } finally {
      delete process.env.HARAKA
      delete process.env.HARAKA_TEST_ROOT
    }

    // formatTestReport handles empty lists cleanly
    const formatted = formatTestReport({
      outcome: 'accepted',
      plugins: [],
      connection: { ip: '127.0.0.1', verb: 'EHLO', helo: 'h', relaying: false },
      envelope: { from: 'a@b', to: ['c@d'] },
      phases: [],
      results: { session: {}, transaction: {} },
      notes: { session: {}, transaction: {} },
    })
    assert.match(formatted, /Result: ACCEPTED/)
  })
})
