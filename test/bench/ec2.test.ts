import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sshLoad } from '../../bench/ec2/remote.ts'
import { defaults } from '../../bench/smtpgen/generate.ts'
import { tmpDir } from '../support/tmp.ts'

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
