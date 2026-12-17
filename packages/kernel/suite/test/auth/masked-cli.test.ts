import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { runAuthCli, runMaskedCli } from '#auth'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-masked-cli-'))
fs.mkdirSync(path.join(root, 'config'))
fs.writeFileSync(path.join(root, 'config', 'auth.ini'), '[main]\nscrypt_cost=10\nscram_iterations=4096\n')
after(() => fs.rmSync(root, { recursive: true, force: true }))

async function run(cli: typeof runMaskedCli, ...args: string[]) {
  let out = ''
  let err = ''
  const code = await cli(['-c', root, ...args], {
    command: 'haraka-suite',
    out: (t) => {
      out += t
    },
    err: (t) => {
      err += t
    },
  })
  return { code, out, err }
}
const masked = (...args: string[]) => run(runMaskedCli, ...args)

const LINE = /^([a-z0-9_.]+@example\.com)\t(\w+)\t([^\t]+)\t(\d{4}-[\d-]+T[\d:.]+Z)\t(-|\d{4}-[\d-]+T[\d:.]+Z)\n$/

test('haraka masked: create, list, disable, enable, delete; one line each', async () => {
  assert.equal((await run(runAuthCli, 'domain', 'add', 'example.com')).code, 0)
  assert.equal((await run(runAuthCli, 'user', 'add', 'alice', '--email', 'alice@example.com')).code, 0)
  const made = await masked(
    'create',
    '--user',
    'alice',
    '--description',
    'Shop',
    '--for-domain',
    'https://shop.example',
  )
  assert.equal(made.code, 0, made.err)
  const [, email, state, label, , last] = LINE.exec(made.out) ?? []
  assert.deepEqual([state, label, last], ['enabled', 'Shop', '-'])
  const prefixed = await masked('create', '--user', 'alice', '--prefix', 'news')
  assert.match(prefixed.out, /^news\d{2,3}@example\.com\tenabled\t-\t/)
  const list = await masked('list', '--user', 'alice')
  assert.equal(list.out, made.out + prefixed.out)
  assert.match((await masked('disable', email as string, '--user', 'alice')).out, new RegExp(`^${email}\\tdisabled\\t`))
  assert.match((await masked('enable', (email as string).toUpperCase(), '--user', 'alice')).out, /\tenabled\t/)
  assert.match((await masked('delete', email as string, '--user', 'alice')).out, /\tdeleted\t/)
})

test('haraka masked: usage, unknown users and addresses, bad prefixes', async () => {
  assert.match((await masked('--help')).out, /^usage: haraka-suite masked/)
  for (const args of [
    [],
    ['list'],
    ['bogus', '--user', 'alice'],
    ['disable', '--user', 'alice'],
    ['list', 'x', '--user', 'a'],
    ['--nope'],
  ])
    assert.equal((await masked(...args)).code, 2, args.join(' '))
  assert.deepEqual(await masked('list', '--user', 'nobody'), { code: 1, out: '', err: 'no user nobody\n' })
  assert.deepEqual(await masked('disable', 'x@example.com', '--user', 'alice'), {
    code: 1,
    out: '',
    err: 'alice has no masked address x@example.com\n',
  })
  const bad = await masked('create', '--user', 'alice', '--prefix', 'Bad-Prefix')
  assert.equal(bad.code, 1)
  assert.match(bad.err, /emailPrefix/)
})
