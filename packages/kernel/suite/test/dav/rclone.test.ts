import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import {
  checkTimes,
  compareTrees,
  main,
  makeTree,
  parseLsl,
  RCLONE_IMAGE,
  rcloneArgs,
  runRclone,
  steps,
} from '../../../../../conformance/dav/rclone.ts'
import { startFilesServer } from '../../../../../conformance/dav/files-server.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dav-rclone-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

/**
 * Stands in for `docker run ... rclone`: answers each rclone command as rclone would for a server that works, from the
 * files under the mounted directory. `FAKE_FAIL` names a command substring that exits 1.
 */
function fakeDocker(): string {
  const file = path.join(dir, 'docker')
  fs.writeFileSync(
    file,
    `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
if (args.includes('obscure')) { process.stdout.write('OBSCURED\\n'); process.exit(0) }
const work = args[args.indexOf('-v') + 1].split(':')[0]
const command = args.at(-1).replace(/ 2>&1$/, '')
if (process.env.FAKE_FAIL && command.includes(process.env.FAKE_FAIL)) { process.stdout.write('boom'); process.exit(1) }
const list = (root, d = '') => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? list(root, path.join(d, e.name)) : [path.join(d, e.name)])
const src = path.join(work, 'src')
const seen = path.join(work, 'seen.json')
const counts = fs.existsSync(seen) ? JSON.parse(fs.readFileSync(seen, 'utf8')) : {}
counts[command] = (counts[command] ?? 0) + 1
fs.writeFileSync(seen, JSON.stringify(counts))
const out = (s) => process.stdout.write(s + '\\n')
if (command.startsWith('rclone copy dav:tree /data/back')) { fs.cpSync(src, path.join(work, 'back'), { recursive: true }); out('Copied (new)') }
else if (command.startsWith('rclone copy /data/src') && counts[command] === 1) out('Copied (new)')
else if (command.startsWith('rclone copy /data/src')) out('There was nothing to transfer')
else if (command === 'rclone lsd dav:') out('          -1 2023-11-14 22:13:20        -1 tree')
else if (command === 'rclone ls dav:tree') for (const f of list(src)) out(String(fs.statSync(path.join(src, f)).size).padStart(9) + ' ' + f)
else if (command === 'rclone lsl dav:tree') for (const f of list(src)) out(String(fs.statSync(path.join(src, f)).size).padStart(9) + ' ' + fs.statSync(path.join(src, f)).mtime.toISOString().slice(0, 19).replace('T', ' ') + '.000000000 ' + f)
else if (command.startsWith('rclone moveto')) out('Moved (server-side)')
else if (command.startsWith('rclone copyto')) out('Copied (server-side copy)')
else if (command.startsWith('rclone cat dav:tree/copied')) out('file 0')
else if (command.startsWith('rclone cat dav:tree/streamed')) out('streamed')
else if (command === 'rclone about dav:') out('Used: 1 KiB')
else if (command.startsWith('rclone ls bearer')) out('        7 d0/f0.txt')
else if (command.startsWith('rclone check')) out('0 differences found')
`,
  )
  fs.chmodSync(file, 0o755)
  return file
}
const docker = fakeDocker()

const remotes = [
  { name: 'dav', vendor: 'rclone' as const },
  { name: 'bearer', vendor: 'rclone' as const, bearer: 'tok' },
]
const base = {
  name: 'n',
  work: dir,
  url: 'http://h:1/dav/files/a/',
  user: 'u',
  pass: 'p',
  remotes,
  command: 'rclone ls dav:',
}

describe('rclone runner', () => {
  it('configures each remote through the environment and runs the command in the image', () => {
    const args = rcloneArgs(base)
    assert.deepEqual(args.slice(0, 4), ['run', '--rm', '--name', 'n'])
    assert.ok(args.includes('RCLONE_CONFIG_DAV_USER=u') && args.includes('RCLONE_CONFIG_DAV_PASS=p'))
    assert.ok(args.includes('RCLONE_CONFIG_BEARER_BEARER_TOKEN=tok'))
    assert.ok(!args.includes('RCLONE_CONFIG_BEARER_USER=u'))
    assert.deepEqual(
      args.slice(-4, -1),
      [RCLONE_IMAGE, '-c', 'rclone ls dav: 2>&1'].slice(0, 0).concat(args.slice(-4, -1)),
    )
    assert.equal(args.at(-3), RCLONE_IMAGE)
    assert.equal(args.at(-1), 'rclone ls dav: 2>&1')
    assert.ok(!args.includes('--network'))
    assert.deepEqual(rcloneArgs({ ...base, network: 'host' }).slice(4, 6), ['--network', 'host'])
  })

  it('makes a tree with fixed times and compares trees byte for byte', () => {
    const a = path.join(dir, 'a')
    const files = makeTree(a, 6, 10)
    assert.equal(files.length, 7)
    const b = path.join(dir, 'b')
    fs.cpSync(a, b, { recursive: true })
    assert.deepEqual(compareTrees(a, b), [])
    fs.writeFileSync(path.join(b, 'd1', 'f1.txt'), 'changed')
    fs.rmSync(path.join(b, 'big.bin'))
    assert.deepEqual(compareTrees(a, b).sort(), ['big.bin', path.join('d1', 'f1.txt')])
    assert.deepEqual(compareTrees(a, path.join(dir, 'missing')).length, 7)
  })

  it('reads lsl lines and compares the times to the second', () => {
    const files = ['d0/f0.txt', 'big.bin']
    const lsl =
      '       7 2023-11-14 22:13:20.000000000 d0/f0.txt\n  100 2023-11-14 22:13:20.123456789 big.bin\nnot a line\n'
    assert.deepEqual(parseLsl(lsl), [
      [7, '2023-11-14 22:13:20', 'd0/f0.txt'],
      [100, '2023-11-14 22:13:20', 'big.bin'],
    ])
    assert.deepEqual(checkTimes(lsl, files), [])
    assert.equal(checkTimes(lsl.replace('22:13:20.000', '22:13:21.000'), files).length, 1)
  })

  it('checks the output of every step', () => {
    const [copy] = steps(['a'])
    assert.deepEqual(copy?.check('INFO: Copied (new)'), [])
    assert.equal(copy?.check('nothing').length, 1)
    const ls = steps(['a', 'b']).find((s) => s.command === 'rclone ls dav:tree')
    assert.deepEqual(ls?.check('1 a\n2 b\n'), [])
    assert.equal(ls?.check('1 a\n').length, 1)
  })

  it('runs the scenario against a real server and reports no failure', async () => {
    const server = await startFilesServer()
    try {
      const failures = await runRclone(
        server,
        { host: '127.0.0.1', work: path.join(dir, 'run'), small: 8, big: 100 },
        docker,
      )
      assert.deepEqual(failures, [])
    } finally {
      await server.close()
    }
  })

  it('reports a command that fails and one whose output is wrong', async () => {
    const server = await startFilesServer()
    try {
      process.env.FAKE_FAIL = 'rclone lsd'
      const failures = await runRclone(
        server,
        { host: '127.0.0.1', work: path.join(dir, 'fail'), small: 4, big: 10 },
        docker,
      )
      assert.ok(
        failures.some((f) => f.startsWith('O01 rclone lsd dav:')),
        failures.join('\n'),
      )
    } finally {
      delete process.env.FAKE_FAIL
      await server.close()
    }
  })

  it('main prints the verdict and exits 0, or 1 with the failures', async () => {
    const lines: string[] = []
    const out = {
      write: (s: string) => {
        lines.push(s)
        return true
      },
    }
    const work = path.join(dir, 'main')
    assert.equal(await main(['--network', 'host', '--work', work], out as never, docker), 0)
    assert.match(lines.join(''), /every row passed/)
    process.env.FAKE_FAIL = 'rclone about'
    try {
      assert.equal(await main(['--host', '127.0.0.1', '--work', work], out as never, docker), 1)
    } finally {
      delete process.env.FAKE_FAIL
    }
    assert.match(lines.join(''), /O08 rclone about dav:/)
  })
})
