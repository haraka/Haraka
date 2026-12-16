import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sshLoad } from '../../bench/ec2/remote.ts'
import { defaults } from '../../bench/smtpgen/generate.ts'
import { tmpDir } from '../support/tmp.ts'

const REPO = path.resolve(import.meta.dirname, '../..')

describe('bench/ec2 remote load', () => {
  it('runs the generator over ssh against the server address and parses its summary', async () => {
    const ssh = path.join(tmpDir('ssh'), 'ssh')
    fs.writeFileSync(
      ssh,
      `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ msgs: 3, argv: process.argv.slice(2) }))\n`,
    )
    fs.chmodSync(ssh, 0o755)
    const r = (await sshLoad(
      'ubuntu@10.0.0.2',
      '/srv/tree',
      '10.0.0.1',
      ssh,
    )({ ...defaults, pipe: true, port: 24500 })) as unknown as {
      msgs: number
      argv: string[]
    }
    assert.equal(r.msgs, 3)
    assert.equal(r.argv[0], 'ubuntu@10.0.0.2')
    assert.match(r.argv[1] as string, /^cd \/srv\/tree && node bench\/smtpgen\/cli\.ts .*host=10\.0\.0\.1/)
    assert.match(r.argv[1] as string, / pipe=1 /)
    assert.match(r.argv[1] as string, / port=24500 /)
  })
})

describe('bench/ec2/haraka-v4/run.sh', () => {
  it('USE_DIST=1 stages only paths of this tree', () => {
    const script = fs.readFileSync(path.join(REPO, 'bench/ec2/haraka-v4/run.sh'), 'utf8')
    const copy = /^\s*cp -a (.*) "\$tmp\/"$/m.exec(script)?.[1]
    assert.ok(copy, 'the copy in prepare_dist')
    const paths = [...copy.matchAll(/"\$REPO\/([^"]+)"/g)].map((m) => m[1] as string)
    assert.ok(paths.includes('packages'))
    for (const p of paths) assert.ok(fs.existsSync(path.join(REPO, p)), p)
  })
})
