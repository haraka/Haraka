import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { main } from '../src/cli.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-classify-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

async function run(...argv: string[]) {
  const out: string[] = []
  const err: string[] = []
  const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t), fetch }
  const code = await main(['shaping', 'classify', ...argv], io)
  return { code, out: out.join(''), err: err.join('') }
}

describe('haraka shaping classify', () => {
  it('names the category and the rule of a reply line or a DSN diagnostic', async () => {
    const empty = path.join(dir, 'empty')
    fs.mkdirSync(empty)
    assert.match(
      (await run('-c', empty, '421 4.7.28 Gmail has detected an unusual rate of email.')).out,
      /^rate_limit \(gmail\/\d+\): too much mail or too many connections, too fast\n$/,
    )
    assert.match(
      (
        await run(
          '-c',
          empty,
          'Diagnostic-Code: smtp; 550 5.1.1 <a@example.com>: Recipient address rejected:',
          'User unknown',
        )
      ).out,
      /^invalid_recipient \(general\/\d+\): /,
    )
    assert.match((await run('550 5.1.1 gone')).out, /^invalid_recipient /)
    assert.deepEqual(await run('-c', empty, '554 Transaction failed'), {
      code: 0,
      out: 'other (no rule): none of the above\n',
      err: '',
    })
  })

  it('tries the operator packs in config/ first', async () => {
    const install = path.join(dir, 'install')
    fs.mkdirSync(path.join(install, 'config'), { recursive: true })
    fs.writeFileSync(
      path.join(install, 'config', 'bounce_rules.yaml'),
      "version: 1\npack: local\nrules:\n  - { category: policy, match: 'unusual rate' }\n",
    )
    assert.equal(
      (await run('-c', install, '421 4.7.28 Gmail has detected an unusual rate of email.')).out,
      "policy (local/0): the receiver's local policy refused the mail\n",
    )
    fs.writeFileSync(path.join(install, 'config', 'bounce_rules.json'), '{"version": 2}')
    const bad = await run('-c', install, '421 slow')
    assert.equal(bad.code, 1)
    assert.match(bad.err, /^haraka shaping classify: .*bounce_rules\.json.*version: expected 1/)
  })

  it('wants a reply', async () => {
    const r = await run()
    assert.equal(r.code, 2)
    assert.match(r.err, /usage: haraka shaping classify \[-c <dir>\] <reply text>/)
  })
})
