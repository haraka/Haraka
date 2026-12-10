import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { sectionRange } from '../../packages/storage/message-index/src/index.ts'
import {
  compareMessage,
  container,
  EXPLANATIONS,
  indexOf,
  main,
  type Reference,
  sectionSpecs,
  startDovecot,
  summarise,
} from '../../conformance/imap/index-diff/run.ts'
import { ADDRESSES, nastyCorpus, prng } from '../../conformance/imap/index-diff/nasty.ts'
import {
  bodyStructureText,
  envelopeText,
  imapString,
  parseValues,
} from '../../conformance/imap/index-diff/serialise.ts'
import { Sink, tmpDir, writeTree } from '../support/tmp.ts'

const dir = tmpDir('index-diff')

/**
 * A reference server built from our own index: LMTP stores messages, IMAP answers FETCH from the index. `bug` plants
 * one wrong answer so the diff has something to find.
 */
async function fakeReference(bug?: 'size' | 'section') {
  const stored: string[] = []
  const sockets = new Set<net.Socket>()
  const track = (s: net.Socket) => {
    sockets.add(s)
    s.once('close', () => sockets.delete(s))
  }
  const answer = (seq: number, items: string): string => {
    const raw = stored[seq - 1] as string
    const ix = indexOf(raw)
    const lit = (s: string) => `{${Buffer.byteLength(s, 'latin1')}}\r\n${s}`
    const parts: string[] = []
    for (const m of items.matchAll(/RFC822\.SIZE|ENVELOPE|BODYSTRUCTURE|BODY\.PEEK\[([^\]]*)\]/g)) {
      if (m[0] === 'RFC822.SIZE') parts.push(`RFC822.SIZE ${ix.size + (bug === 'size' ? 1 : 0)}`)
      else if (m[0] === 'ENVELOPE') parts.push(`ENVELOPE ${envelopeText(ix.envelope)}`)
      else if (m[0] === 'BODYSTRUCTURE') parts.push(`BODYSTRUCTURE ${bodyStructureText(ix.bodyStructure)}`)
      else {
        const spec = m[1] as string
        const r = spec ? sectionRange(ix.root, spec) : { start: 0, end: Buffer.byteLength(raw, 'latin1') }
        const text = r ? Buffer.from(raw, 'latin1').subarray(r.start, r.end).toString('latin1') : ''
        parts.push(bug === 'section' && spec === 'TEXT' ? 'BODY[TEXT] NIL' : `BODY[${spec}] ${lit(text)}`)
      }
    }
    return `* ${seq} FETCH (${parts.join(' ')})\r\n`
  }
  const imap = net.createServer((s) => {
    track(s)
    s.setEncoding('latin1')
    s.write('* OK fake\r\n')
    let buf = ''
    s.on('data', (d: string) => {
      buf += d
      for (let i = buf.indexOf('\r\n'); i >= 0; i = buf.indexOf('\r\n')) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const [tag, cmd, ...rest] = line.split(' ')
        const seq = Number(rest[0])
        const missing = cmd === 'FETCH' && !stored[seq - 1]
        const fetch = cmd === 'FETCH' && !missing ? answer(seq, rest.slice(1).join(' ')) : ''
        s.write(`${fetch}${tag} ${missing ? 'BAD' : 'OK'} done\r\n`, 'latin1')
      }
    })
  })
  const lmtp = net.createServer((s) => {
    track(s)
    s.setEncoding('latin1')
    s.write('220 fake\r\n')
    let buf = ''
    let data: string | null = null
    s.on('data', (d: string) => {
      buf += d
      for (let i = buf.indexOf('\r\n'); i >= 0; i = buf.indexOf('\r\n')) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 2)
        if (data !== null) {
          if (line === '.') {
            stored.push(data)
            data = null
            s.write('250 ok\r\n')
          } else data += `${line.replace(/^\./, '')}\r\n`
        } else if (line === 'DATA') {
          data = ''
          s.write('354 go\r\n')
        } else if (line === 'QUIT') s.end('221 bye\r\n')
        else s.write('250 ok\r\n')
      }
    })
  })
  const listen = (srv: net.Server) =>
    new Promise<number>((resolve) => srv.listen(0, '127.0.0.1', () => resolve((srv.address() as net.AddressInfo).port)))
  const [imapPort, lmtpPort] = [await listen(imap), await listen(lmtp)]
  return {
    ports: `${imapPort},${lmtpPort}`,
    imapPort,
    lmtpPort,
    close: async () => {
      for (const s of sockets) s.destroy()
      imap.close()
      lmtp.close()
    },
  }
}

const servers: { close(): Promise<void> }[] = []
after(async () => {
  for (const s of servers) await s.close()
})
const reference = async (bug?: 'size' | 'section') => {
  const s = await fakeReference(bug)
  servers.push(s)
  return s
}

const fakeDocker = path.join(dir, 'docker')
fs.writeFileSync(
  fakeDocker,
  `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(path.join(dir, 'docker.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n')\n`,
)
fs.chmodSync(fakeDocker, 0o755)

describe('index diff: serialiser', () => {
  it('writes IMAP strings, lists and both body forms', () => {
    assert.equal(imapString(null), 'NIL')
    assert.equal(imapString('plain'), '"plain"')
    assert.equal(imapString('q"uote'), '{6}\r\nq"uote')
    assert.equal(imapString('ä'), '{2}\r\n\xc3\xa4')
    const ix = indexOf(
      'From: a@b\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Language: en, de\r\nContent-Disposition: inline; x=y\r\n\r\nx\r\n--b\r\nContent-Type: message/rfc822\r\n\r\nSubject: s\r\n\r\ny\r\n--b--\r\n',
    )
    const text = bodyStructureText(ix.bodyStructure)
    assert.match(text, /\("en" "de"\) NIL\)/)
    assert.match(text, /\("inline" \("x" "y"\)\)/)
    assert.equal(
      bodyStructureText(ix.bodyStructure, false),
      '(("text" "plain" ("charset" "us-ascii") NIL NIL "7bit" 1 0)("message" "rfc822" NIL NIL NIL "7bit" 15 (NIL "s" NIL NIL NIL NIL NIL NIL NIL NIL) ("text" "plain" ("charset" "us-ascii") NIL NIL "7bit" 1 0) 2) "mixed")',
    )
    assert.deepEqual(parseValues(envelopeText(ix.envelope))[0], [
      null,
      null,
      [[null, null, 'a', 'b']],
      [[null, null, 'a', 'b']],
      [[null, null, 'a', 'b']],
      null,
      null,
      null,
      null,
      null,
    ])
  })

  it('parses atoms, numbers, quoted strings, literals, sections and unclosed lists', () => {
    assert.deepEqual(parseValues('(A "q\\"x" {3}\r\nlit 12 NIL BODY[1.MIME] BODY[HEADER.FIELDS (A B)]<0> ()) ('), [
      ['A', 'q"x', 'lit', '12', null, 'BODY[1.MIME]', 'BODY[HEADER.FIELDS (A B)]<0>', []],
      [],
    ])
    assert.deepEqual(parseValues(')'), [')'])
    assert.deepEqual(parseValues('  '), [])
  })
})

describe('index diff: generated corpus', () => {
  it('is reproducible from its seed and covers the address pool', () => {
    assert.deepEqual(nastyCorpus(20, 7), nastyCorpus(20, 7))
    assert.notDeepEqual(nastyCorpus(5, 1), nastyCorpus(5, 2))
    const r = prng(1)
    assert.ok(r() >= 0 && r() < 1)
    const big = nastyCorpus(200, 3)
    assert.ok(big.every((m) => m.endsWith('\r\n')))
    assert.ok(ADDRESSES.some((a) => big.some((m) => m.includes(a))))
  })
})

describe('index diff: comparison', () => {
  const raw = 'Subject: s\r\nContent-Type: message/global\r\n\r\nFrom: \xdc <a@b>\r\n\r\nbody\r\n'
  const ix = indexOf(raw)
  const sections = Object.fromEntries(
    sectionSpecs(ix.root).map((s) => {
      const r = sectionRange(ix.root, s)
      return [s, r ? raw.slice(r.start, r.end) : '']
    }),
  )
  const ref: Reference = {
    bytes: raw,
    size: ix.size,
    envelope: parseValues(envelopeText(ix.envelope))[0] ?? null,
    bodyStructure: parseValues(bodyStructureText(ix.bodyStructure))[0] ?? null,
    sections,
  }

  it('finds no difference against itself and names the documented ones', () => {
    assert.deepEqual(compareMessage(1, ref), [])
    assert.deepEqual(sectionSpecs(ix.root), ['HEADER', 'TEXT', '1', '1.MIME', '1.HEADER', '1.TEXT', '1.1', '1.1.MIME'])
    const dovecot: Reference = {
      ...ref,
      size: ix.size + 1,
      envelope: ref.envelope,
      bodyStructure: ['message', 'global', null, null, null, '7bit', '21', null, null, null, null],
      sections: { ...sections, '1.1': 'other', TEXT: 'x' },
    }
    const diffs = compareMessage(2, dovecot)
    assert.deepEqual(
      diffs.map((d) => [d.item, d.reason?.slice(0, 14) ?? null]),
      [
        ['RFC822.SIZE', null],
        ['BODYSTRUCTURE', 'message/global'],
        ['BODY[TEXT]', 'message/global'],
        ['BODY[1.1]', 'message/global'],
      ],
    )
    const latin1 = compareMessage(3, {
      ...ref,
      bytes: 'From: \xdc <a@b>\r\n\r\nx',
      size: 18,
      envelope:
        parseValues(
          '(NIL NIL (("\xdc" NIL "a" "b")) (("\xdc" NIL "a" "b")) (("\xdc" NIL "a" "b")) NIL NIL NIL NIL NIL)',
        )[0] ?? null,
      bodyStructure:
        parseValues('("text" "plain" ("charset" "us-ascii") NIL NIL "7bit" 1 0 NIL NIL NIL NIL)')[0] ?? null,
      sections: {},
    })
    assert.deepEqual(
      latin1.map((d) => d.reason?.slice(0, 5)),
      ['8-bit'],
    )
    const report = summarise(3, 9, [...diffs, ...latin1])
    assert.deepEqual([report.differing, report.unexplained, report.byItem['BODY[n.]']], [2, 1, 1])
    assert.equal(EXPLANATIONS.length, 3)
    assert.equal(
      EXPLANATIONS[0]?.test({ message: 1, item: 'BODY[1]', ours: '', reference: '', reason: null }, ix),
      false,
    )
  })
})

describe('index diff: runner', () => {
  writeTree(dir, { 'tests/a.mbox': 'From x\nSubject: one\n\nbody\n', 'extra.mbox': 'From y\nSubject: two\n\nb\n' })

  it('reports no unexplained difference against a matching reference', async () => {
    const s = await reference()
    const out = new Sink()
    const report = path.join(dir, 'out', 'r.json')
    const args = [
      '--port',
      s.ports,
      '--user',
      'u',
      '--tests',
      path.join(dir, 'tests'),
      '--mbox',
      path.join(dir, 'extra.mbox'),
    ]
    assert.equal(await main([...args, '--generated', '20', '--report', report], out), 0)
    assert.match(out.text, /27 messages, \d+ sections, \d+ messages differ, 0 unexplained/)
    assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).messages, 27)
  })

  it('fails on a planted difference and starts and removes its container', async () => {
    for (const bug of ['size', 'section'] as const) {
      const s = await reference(bug)
      fs.rmSync(path.join(dir, 'docker.log'), { force: true })
      const out = new Sink()
      const args = ['--port', s.ports, '--generated', '3', '--start-dovecot', '--report', path.join(dir, `${bug}.json`)]
      assert.equal(await main(args, out, fakeDocker), 1)
      const calls = fs
        .readFileSync(path.join(dir, 'docker.log'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as string[])
      const run = calls.find((c) => c[0] === 'run') ?? []
      assert.ok(run[3]?.startsWith(`${container}-`))
      assert.ok(run.includes(`127.0.0.1:${s.imapPort}:31143`))
      assert.deepEqual(calls.at(-1), ['rm', '-f', run[3]])
    }
  })

  it('gives up when the reference never greets', async () => {
    const closed = net.createServer().listen(0)
    await new Promise((r) => closed.once('listening', r))
    const port = (closed.address() as net.AddressInfo).port
    closed.close()
    await assert.rejects(startDovecot(port, port, fakeDocker, 200), /no greeting/)
  })

  it('stops on a failed FETCH', async () => {
    const { fetchReference } = await import('../../conformance/imap/index-diff/run.ts')
    const { RawImap } = await import('../../conformance/clients/imap-raw.ts')
    const s = await reference()
    const c = new RawImap(s.imapPort)
    await c.greeting
    await assert.rejects(
      fetchReference(c, 1, () => []),
      /FETCH 1/,
    )
    c.close()
  })
})
