import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { canonical, expandSet, normalise, sortList } from '../../conformance/dovecot/normalise.ts'
import { edgeCases, loadCorpus, mbox } from '../../conformance/dovecot/corpus.ts'
import { compare, deliver, transcript } from '../../conformance/dovecot/replay.ts'
import { lmtpSend } from '../../conformance/clients/lmtp.ts'
import { differential, main as diffMain, startDovecot } from '../../conformance/dovecot/diff.ts'
import { SCRIPT } from '../../conformance/dovecot/script.ts'
import {
  fetchTests,
  imaptestArgs,
  main as imaptestMain,
  parseCompliance,
  runImaptest,
  stressClasses,
} from '../../conformance/imaptest/run.ts'
import { docker, runDetached } from '../../conformance/lib/docker.ts'
import { startMini, type MiniServer } from '../support/mini-imap.ts'
import { Sink, tmpDir, writeTree } from '../support/tmp.ts'

const dir = tmpDir('runners')
/** stands in for the docker CLI: logs its arguments, prints $FAKE_STDOUT, exits with $FAKE_EXIT */
const fakeBin = (name: string, body: string) => {
  const file = path.join(dir, name)
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`)
  fs.chmodSync(file, 0o755)
  return file
}
const fakeDocker = fakeBin(
  'docker',
  `const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(path.join(dir, 'docker.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n')
if (process.env.FAKE_STDOUT) process.stdout.write(fs.readFileSync(process.env.FAKE_STDOUT, 'utf8'))
process.exit(Number(process.env.FAKE_EXIT ?? 0))`,
)
const dockerCalls = () =>
  fs
    .readFileSync(path.join(dir, 'docker.log'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as string[])
const withEnv = async <T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
  Object.assign(process.env, env)
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(env)) delete process.env[k]
  }
}

const servers: MiniServer[] = []
after(async () => {
  for (const s of servers) await s.close()
})
const mini = async (bug?: 'odd-fetch') => {
  const s = await startMini({ bug })
  servers.push(s)
  return s
}

const compliance = `*** Test append command 5/20 (line 16)
 - failed: Missing 1 untagged replies (1 mismatches)
Error: imaptest[10]: Keyword used without being in FLAGS: $keyword1: * 5 FETCH (FLAGS (\\Flagged $keyword1))
74 test groups: 6 failed, 36 skipped due to missing capabilities
base protocol: 8/458 individual commands failed
extensions: 1/101 individual commands failed
`

describe('Dovecot differential: normalising', () => {
  it('hides tags, text, UIDVALIDITY, MODSEQ, INTERNALDATE and Dovecot keywords', () => {
    const v = new Map<string, string>()
    assert.deepEqual(
      normalise(
        [
          'T7 OK [READ-WRITE] Select completed (0.001 + 0.000 secs).',
          '* OK [UIDVALIDITY 1764000000] UIDs valid',
          '* OK [CAPABILITY IMAP4rev1 IDLE] ready',
          'T9 OK [COPYUID 1764000000 1:3 4:6] Copied',
          '* 1 FETCH (MODSEQ (12) INTERNALDATE "28-Nov-2026 10:00:00 +0000" FLAGS ($HasNoAttachment \\Seen))',
        ],
        v,
      ),
      [
        'TAG OK [READ-WRITE]',
        '* OK [UIDVALIDITY V]',
        '* OK [CAPABILITY]',
        'TAG OK [COPYUID V 1:3 4:6]',
        '* 1 FETCH (MODSEQ (M) INTERNALDATE "D" FLAGS (\\Seen))',
      ],
    )
  })

  it('canonicalises what the RFCs leave to the server', () => {
    assert.equal(sortList('b a  c'), 'a b c')
    assert.equal(expandSet('1:3,7'), '1,2,3,7')
    assert.deepEqual(
      canonical([
        '* LIST (\\HasNoChildren \\Archive) "/" "Archive"',
        '* LIST () "/" INBOX',
        '* STATUS INBOX (UIDNEXT 5 MESSAGES 4)',
        '* 1 FETCH (FLAGS (\\Seen \\Answered) BODY[header.fields (subject)] {2}',
        '* 1 FETCH (BODYSTRUCTURE ("text" "plain" ("charset" "us-ascii") NIL NIL "7bit" 4 1 NIL NIL NIL NIL))',
        'TAG OK[COPYUID V 1:2 5:6]',
      ]),
      [
        '* LIST () "/" INBOX',
        '* LIST (\\Archive \\HasNoChildren) "/" Archive',
        '* STATUS INBOX (MESSAGES 4 UIDNEXT 5)',
        '* 1 FETCH (FLAGS (\\Answered \\Seen) BODY[HEADER.FIELDS (SUBJECT)] {2}',
        '* 1 FETCH (BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 4 1))',
        'TAG OK[COPYUID V 1,2 5,6]',
      ],
    )
  })

  it('reads mbox corpora and adds the edge cases', () => {
    writeTree(dir, {
      'tests/a.mbox': 'From x\nSubject: one\n\nbody\nFrom y\nSubject: two\n\n\n',
      'tests/skip.txt': '',
      'extra.mbox': 'From z\r\nSubject: three\r\n\r\nb\r\n',
    })
    assert.deepEqual(mbox(path.join(dir, 'tests/a.mbox')), ['Subject: one\r\n\r\nbody\r\n', 'Subject: two\r\n'])
    const corpus = loadCorpus([path.join(dir, 'tests')], [path.join(dir, 'extra.mbox')])
    assert.equal(corpus.length, 3 + edgeCases.length)
  })

  it('reports each differing command, before and after canonical ordering', () => {
    const report = compare(
      [['* OK hi'], ['* FLAGS (\\Seen \\Answered)', 'T1 OK']],
      [['* OK hi'], ['* FLAGS (\\Answered \\Seen)', 'T1 OK']],
      ['FETCH'],
      1,
    )
    assert.equal(report.differing, 1)
    assert.equal(report.canonicalDiffering, 0)
    assert.match(transcript([['* OK x']], []), /^>>> \(greeting\)\n\* OK$/)
    assert.equal(compare([[]], [], [], 0).differing, 0)
  })
})

describe('Dovecot differential: replay', () => {
  const corpus = ['X-Id: 1\r\nSubject: a\r\n\r\nbody\r\n', 'X-Id: 2\r\nSubject: b\r\n\r\nbody\r\n']
  const script = ['SELECT INBOX', 'UID FETCH 1:* (UID FLAGS)', 'BOGUS']

  it('finds no difference between two equal servers and every difference with a planted one', async () => {
    const [a, b, a2, c] = [await mini(), await mini(), await mini(), await mini('odd-fetch')]
    const side = (s: MiniServer) => ({ imapPort: s.imapPort, lmtpPort: s.lmtpPort, user: 'u', pass: 'p' })
    const same = await differential({ ours: side(a), reference: side(b), rcptDomain: 'x', corpus, script })
    assert.equal(same.report.canonicalDiffering, 0)
    const odd = await differential({ ours: side(a2), reference: side(c), rcptDomain: 'x', corpus, script })
    assert.deepEqual(
      odd.report.canonicalDiffs.map((d) => d.command),
      ['UID FETCH 1:* (UID FLAGS)'],
    )
  })

  it('returns per-recipient LMTP replies and stops a delivery that is refused', async () => {
    const s = await mini()
    assert.deepEqual(await lmtpSend(s.lmtpPort, ['nobody@x'], 'Subject: a\r\n\r\nb'), ['550 5.1.1 no such user'])
    const both = await lmtpSend(s.lmtpPort, ['nobody@x', 'u@x'], Buffer.from('Subject: a\r\n\r\n.dot\r\n'))
    assert.match(both[1] as string, /^250 .* uid=1$/)
    await assert.rejects(deliver(s.lmtpPort, 'nobody@x', ['Subject: a\r\n\r\nb\r\n']), /delivery to \d+ failed: 550/)
    await assert.rejects(lmtpSend(1, ['u@x'], 'x'), /ECONNREFUSED|closed/)
  })

  it('fails a run on an unexplained difference unless it is documented', async () => {
    const [a, b] = [await mini(), await mini('odd-fetch')]
    writeTree(dir, {
      'none/empty.mbox': '',
      'expected.json': JSON.stringify(SCRIPT),
      'reasons.json': JSON.stringify(SCRIPT.map((command) => ({ command, reason: 'documented' }))),
    })
    const report = path.join(dir, 'out', 'report.json')
    const args = [
      '--ours',
      `${a.imapPort},${a.lmtpPort}`,
      '--reference',
      `${b.imapPort},${b.lmtpPort}`,
      '--user',
      'u',
      '--tests',
      path.join(dir, 'none'),
      '--report',
      report,
    ]
    const out = new Sink()
    const code = await diffMain(args, out)
    assert.equal(fs.existsSync(report.replace('.json', '-reference.txt')), true)
    assert.equal(code, JSON.parse(fs.readFileSync(report, 'utf8')).canonicalDiffering ? 1 : 0)
    assert.equal(await diffMain([...args, '--expected', path.join(dir, 'expected.json')], out), 0)
    assert.match(out.text, /0 unexplained/)
    assert.equal(await diffMain([...args, '--expected', path.join(dir, 'reasons.json')], out), 0)
    await assert.rejects(diffMain([], out), /--ours/)
  })

  it('starts and removes the Dovecot container around a run', async () => {
    const [a, ref] = [await mini(), await mini()]
    fs.rmSync(path.join(dir, 'docker.log'), { force: true })
    const out = new Sink()
    const report = path.join(dir, 'dv', 'r.json')
    const args = [
      '--ours',
      `${a.imapPort},${a.lmtpPort}`,
      '--reference',
      `${ref.imapPort},${ref.lmtpPort}`,
      '--start-dovecot',
      '--user',
      'u',
      '--tests',
      path.join(dir, 'none'),
      '--report',
      report,
    ]
    await diffMain(args, out, fakeDocker)
    const calls = dockerCalls()
    const run = calls.find((c) => c[0] === 'run') ?? []
    assert.match(run[3] ?? '', /^haraka-v4-dovecot-diff-/)
    assert.ok(run.includes(`127.0.0.1:${ref.imapPort}:31143`))
    assert.deepEqual(calls.at(-1), ['rm', '-f', run[3]])
    const container = await startDovecot(ref.imapPort, ref.lmtpPort, fakeDocker)
    await container.stop()
  })
})

describe('imaptest runner', () => {
  it('builds compliance and stress invocations', () => {
    const base = { host: 'h', port: 1143, user: 'u', pass: 'p', testsDir: '/t' }
    assert.deepEqual(imaptestArgs({ ...base, mode: 'compliance' }).slice(-5), [
      'host=h',
      'port=1143',
      'user=u',
      'pass=p',
      'test=/tests',
    ])
    const stress = imaptestArgs({ ...base, mode: 'stress', clients: 3, secs: 5, network: 'host' })
    assert.deepEqual(stress.slice(0, 4), ['run', '--rm', '--network', 'host'])
    assert.deepEqual(stress.slice(-3), ['mbox=/tests/default.mbox', 'clients=3', 'secs=5'])
    assert.deepEqual(imaptestArgs({ ...base, mode: 'stress' }).slice(-2), ['clients=10', 'secs=60'])
  })

  it('parses the compliance summary and classifies stress errors', () => {
    assert.deepEqual(parseCompliance(compliance), {
      groups: 74,
      failedGroups: 6,
      skippedGroups: 36,
      base: { failed: 8, total: 458 },
      extensions: { failed: 1, total: 101 },
      failures: ['append command 5/20'],
    })
    assert.equal(parseCompliance('').groups, 0)
    assert.deepEqual(
      stressClasses(
        'Error: UID changed for sequence 3: 4 -> 5: * 3 FETCH (UID 5)\nError: imaptest[2]: Keyword used without being in FLAGS: $x: * 1 FETCH (FLAGS ($x))\n',
      ),
      {
        'Error: UID changed for sequence N: N -> N: * N FETCH': 1,
        'Error: Keyword used without being in FLAGS: $KW: * N FETCH': 1,
      },
    )
  })

  it('clones only src/tests once', async () => {
    const git = fakeBin(
      'git',
      `const fs = require('node:fs'); const a = process.argv.slice(2); if (a[0] === 'clone') fs.mkdirSync(a.at(-1) + '/src/tests', { recursive: true })`,
    )
    const target = path.join(dir, 'imaptest-src')
    assert.equal(await fetchTests(target, git), path.join(target, 'src', 'tests'))
    assert.equal(await fetchTests(target, path.join(dir, 'no-git')), path.join(target, 'src', 'tests'))
  })

  it('keeps the report of a failing imaptest run and gates on failures', async () => {
    const outFile = path.join(dir, 'compliance.out')
    fs.writeFileSync(outFile, compliance)
    writeTree(dir, { 'it/src/tests/x': '' })
    const args = ['--port', '1', '--tests', path.join(dir, 'it'), '--output', path.join(dir, 'saved.out')]
    const out = new Sink()
    assert.equal(await withEnv({ FAKE_STDOUT: outFile, FAKE_EXIT: '1' }, () => imaptestMain(args, out, fakeDocker)), 1)
    assert.equal(fs.readFileSync(path.join(dir, 'saved.out'), 'utf8'), compliance)
    assert.equal(
      await withEnv({ FAKE_STDOUT: outFile }, () => imaptestMain([...args, '--max-failed', '9'], out, fakeDocker)),
      0,
    )
    assert.equal(
      await withEnv({ FAKE_STDOUT: outFile }, () => imaptestMain([...args, '--mode', 'stress'], out, fakeDocker)),
      1,
    )
    assert.equal(
      await withEnv({ FAKE_STDOUT: outFile }, () =>
        imaptestMain([...args, '--mode', 'stress', '--max-failed', '5', '--network', 'host'], out, fakeDocker),
      ),
      0,
    )
    await assert.rejects(
      withEnv({ FAKE_EXIT: '2' }, () =>
        runImaptest({ host: 'h', port: 1, user: 'u', pass: 'p', testsDir: dir, mode: 'compliance' }, fakeDocker),
      ),
    )
  })

  it('wraps docker run and rm', async () => {
    assert.equal(await docker(['version'], fakeDocker), '')
    const c = await withEnv({ FAKE_EXIT: '1' }, () => runDetached('n', ['img'], fakeDocker).catch((e: Error) => e))
    assert.ok(c instanceof Error)
  })
})
