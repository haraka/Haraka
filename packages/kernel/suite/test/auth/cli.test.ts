import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { openSqliteDb, type Principal, runAuthCli, SessionStore, SqlDirectory, SqlKeyValueStore } from '#auth'

const user = os.userInfo().username
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-cli-'))
fs.mkdirSync(path.join(root, 'config'))
fs.writeFileSync(path.join(root, 'config', 'auth.ini'), '[main]\nscrypt_cost=10\nscram_iterations=4096\n')
after(() => fs.rmSync(root, { recursive: true, force: true }))

async function cli(args: string, stdin = '') {
  let out = ''
  let err = ''
  const code = await runAuthCli(['-c', root, ...args.split(' ').filter(Boolean)], {
    out: (t) => {
      out += t
    },
    err: (t) => {
      err += t
    },
    stdin: async () => stdin,
  })
  return { code, out, err }
}

async function cliArgs(...args: string[]) {
  let out = ''
  let err = ''
  const code = await runAuthCli(['-c', root, ...args], {
    out: (t) => {
      out += t
    },
    err: (t) => {
      err += t
    },
  })
  return { code, out, err }
}

test('domains, users, passwords, aliases, app passwords, resolve', async () => {
  assert.match((await cli('domain add example.com')).out, /^added domain example\.com\n/)
  assert.deepEqual(await cli('domain add example.net --alias-of example.com'), {
    code: 0,
    out: 'added domain example.net (alias of example.com)\n',
    err: '',
  })
  assert.equal(
    (await cli('domain list')).out,
    'example.com\tlocal\tseparators + (default)\nexample.net\talias\texample.com\n',
  )
  const added = await cli(
    'user add alice@example.com --password-stdin --operator --display-name Alice',
    'pencil-pencil\n',
  )
  assert.deepEqual(added, { code: 0, out: 'added alice@example.com\n', err: '' })
  assert.equal((await cli('user add bob --email bob@example.com --tenant-admin')).out, 'added bob\n')
  assert.deepEqual(await cli('user role bob --add operator'), {
    code: 0,
    out: 'bob: roles operator, tenant-admin\n',
    err: '',
  })
  assert.equal((await cli('user role bob --remove tenant-admin')).out, 'bob: role operator\n')
  assert.equal((await cli('user role bob --add operator')).out, 'bob: role operator\n', 'adding a role it has is fine')
  assert.equal((await cli('user role nobody --add operator')).err, 'no principal nobody\n')
  assert.equal((await cli('user add carol --email carol@example.com')).code, 0)
  assert.equal((await cli('user passwd carol --password-stdin', 'carol-password')).code, 0)
  assert.equal((await cli('user passwd carol')).code, 2)
  assert.equal((await cli('user passwd carol --password-stdin', '')).code, 1)
  assert.deepEqual(await cli('user disable carol'), { code: 0, out: 'disabled carol\n', err: '' })
  assert.equal(
    (await cli('user list')).out,
    'alice@example.com\tindividual\tenabled\talice@example.com\toperator\nbob\tindividual\tenabled\tbob@example.com\toperator\ncarol\tindividual\tdisabled\tcarol@example.com\n',
  )
  assert.deepEqual(await cli('user enable carol'), { code: 0, out: 'enabled carol\n', err: '' })
  assert.equal((await cli('user role carol --remove operator')).out, 'carol: no roles\n')
  assert.equal(
    (await cli('alias add sales@example.com carol@example.com x@remote.example')).out,
    'sales@example.com -> carol@example.com, x@remote.example\n',
  )
  assert.deepEqual(JSON.parse((await cli('resolve sales@example.net')).out), {
    type: 'alias',
    targets: ['carol@example.com', 'x@remote.example'],
  })
  assert.equal((await cli('alias del sales@example.com')).code, 0)
  const app = await cli('app-password carol --label phone --scope imap --scope smtp')
  assert.match(app.out, /^[a-z2-7]{4}(-[a-z2-7]{4}){5}\tc[a-z2-7]+\timap,smtp\n$/)
  assert.match((await cli('app-password carol')).out, /\tall protocols\n$/)
  assert.equal((await cli('user del carol')).code, 0)
  assert.equal((await cli('user del carol')).err, 'no principal carol\n')
  assert.equal((await cli('user list --tenant none')).out, '')
})

test('adding a user twice says it exists', async () => {
  assert.equal((await cli('domain add example.org')).code, 0)
  assert.equal((await cli('user add dana@example.org')).code, 0)
  assert.deepEqual(await cli('user add dana@example.org'), {
    code: 1,
    out: '',
    err: 'dana@example.org already exists\n',
  })
})

test('an install the user may not read: one line naming config/auth.ini', {
  skip: process.getuid?.() === 0 && 'root reads anywhere',
}, async () => {
  fs.chmodSync(root, 0o000)
  try {
    assert.deepEqual(await cli('user list'), {
      code: 1,
      out: '',
      err: `cannot read ${path.join(root, 'config', 'auth.ini')}: permission denied (Haraka runs as ${user}: make it the owner, e.g. sudo chown -R ${user}: ${root})\n`,
    })
  } finally {
    fs.chmodSync(root, 0o755)
  }
})

test('usage errors exit 2', async () => {
  for (const bad of [
    '',
    'nope',
    'user add',
    'alias add a@example.com',
    'resolve',
    'domain add',
    'user passwd',
    'user enable',
    'user del',
    'user role',
    'user role carol',
    'user role carol --add superuser',
    'user role carol --remove superuser',
    'alias del',
    'app-password',
    'user list --frobnicate',
    'user add carol --email',
  ]) {
    const r = await cli(bad)
    assert.equal(r.code, 2, bad)
    assert.match(r.err, /usage: haraka auth /)
  }
})

test('a bad command prints the usage before the directory is opened or made', async () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-cli-fresh-'))
  try {
    for (const bad of [
      'frobnicate',
      '',
      'user',
      'user frobnicate',
      'user add',
      'user passwd bob',
      'user role bob --add superuser',
      'alias add a@example.com',
      'app-password',
    ]) {
      const errs: string[] = []
      const code = await runAuthCli(['-c', fresh, ...bad.split(' ').filter(Boolean)], {
        out: () => {},
        err: (t) => void errs.push(t),
        stdin: async () => '',
      })
      assert.equal(code, 2, bad)
      assert.match(errs.join(''), /usage: haraka auth /, bad)
      assert.deepEqual(fs.readdirSync(fresh), [], bad)
    }
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true })
  }
})

test('a read-only directory refuses writes', async () => {
  const ro = fs.mkdtempSync(path.join(root, 'ldap-'))
  fs.writeFileSync(
    path.join(ro, 'auth.ini'),
    '[directory]\nbackend=ldap\n[ldap]\nurl=ldap://127.0.0.1:1\nbind_dn=cn=x\nbind_password=x\nbase_dn=dc=x\ndomains=example.com\n',
  )
  let err = ''
  const code = await runAuthCli(['-c', ro, 'domain', 'list'], {
    out: () => {},
    err: (t) => {
      err += t
    },
    stdin: async () => '',
  })
  assert.equal(code, 1)
  assert.match(err, /read-only/)
})

test('the default io writes to stdout and stderr', async () => {
  assert.equal(await runAuthCli(['-c', root, 'domain', 'list']), 0)
  assert.equal(await runAuthCli(['-c', root, 'bogus']), 2)
})

test('credential changes end the sessions a running server holds', async () => {
  assert.equal((await cli('domain add example.org')).code, 0)
  assert.equal((await cli('user add dave@example.org --password-stdin', 'dave-password')).code, 0)
  const db = openSqliteDb(path.join(root, 'data', 'directory.sqlite'))
  try {
    const sessions = new SessionStore({ kv: new SqlKeyValueStore(db), idleMs: 3_600_000, absoluteMs: 86_400_000 })
    const session = async () => {
      const p = JSON.parse((await cli('resolve dave@example.org')).out) as { principal: { id: string } }
      return (
        await sessions.create(
          { principal: p.principal.id as never, username: 'dave', credential: 'password', mechanism: 'PASSWORD' },
          'bearer',
        )
      ).token
    }
    for (const command of [
      ['user passwd dave@example.org --password-stdin', 'dave-password-2'],
      ['user disable dave@example.org', ''],
      ['user sign-out-everywhere dave@example.org', ''],
    ] as const) {
      await cli('user enable dave@example.org')
      const token = await session()
      assert.ok(await sessions.get(token))
      const r = await cli(command[0], command[1])
      assert.equal(r.code, 0, r.err)
      assert.equal(await sessions.get(token), null, command[0])
    }
    await cli('user enable dave@example.org')
    const app = (await cli('app-password dave@example.org')).out
    assert.match(app, /\t/)
    await cli('user sign-out-everywhere dave@example.org')
    assert.match((await cli('app-password dave@example.org')).out, /\t/, 'new ones can be made')
    const dir = new SqlDirectory({ db })
    const dave = (await dir.lookup('dave@example.org')) as Principal
    const apps = async () => (await dir.credentials(dave.id)).filter((c) => c.kind === 'app-password').length
    assert.equal((await cli('user passwd dave@example.org --password-stdin', 'dave-password-3')).code, 0)
    assert.equal(await apps(), 1, 'a password change keeps app passwords')
    const revoked = await cli('user passwd dave@example.org --password-stdin --revoke-app-passwords', 'dave-password-4')
    assert.equal(revoked.out, 'password set for dave@example.org; app passwords revoked\n', revoked.err)
    assert.equal(await apps(), 0)
    const token = await session()
    assert.equal((await cli('user del dave@example.org')).code, 0)
    assert.equal(await sessions.get(token), null, 'user del')
  } finally {
    db.close()
  }
})

test('with a memory KV the CLI says a running server keeps its sessions', async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-cli-mem-'))
  try {
    fs.writeFileSync(path.join(other, 'auth.ini'), '[main]\nscrypt_cost=10\n[kv]\nbackend=memory\n')
    const io = { out: () => {}, err: (t: string) => void errs.push(t), stdin: async () => 'pw-pw-pw-pw' }
    const errs: string[] = []
    assert.equal(await runAuthCli(['-c', other, 'user', 'add', 'frank', '--password-stdin'], io), 0)
    assert.equal(await runAuthCli(['-c', other, 'user', 'passwd', 'frank', '--password-stdin'], io), 0)
    assert.match(errs.join(''), /backend = memory: a running server keeps its sessions/)
  } finally {
    fs.rmSync(other, { recursive: true, force: true })
  }
})

test('domain separators: set on add, changed with domain set, shown by domain list', async () => {
  const added = await cli('domain add sep.example --separators +-')
  assert.equal(added.out.split('\n')[0], 'added domain sep.example (separators +-)')
  assert.equal(
    (await cliArgs('domain', 'set', 'sep.example', '--separators', '')).out,
    'sep.example: separators none\n',
  )
  assert.match((await cli('domain list')).out, /^sep\.example\tlocal\tseparators none$/m)
  assert.equal((await cli('domain set sep.example --separators -')).out, 'sep.example: separators -\n')
  assert.equal((await cli('domain set sep.example --separators default')).out, 'sep.example: separators + (default)\n')
  assert.deepEqual(await cli('domain set sep.example --separators +#'), {
    code: 1,
    out: '',
    err: 'separators must be some of +-_=., each at most once: "+#"\n',
  })
  assert.equal((await cli('domain set nowhere.example --separators -')).err, 'no domain nowhere.example\n')
  const missing = await cli('domain set sep.example')
  assert.equal(missing.code, 2)
  assert.match(missing.err, /^domain set: --separators, --language or --dmarc-reports is required\n/)
  assert.match((await cli('--help')).out, /domain set <name> \[--separators <chars>\|default\]/)
})

test('domain language: set on add, changed with domain set, kept by a separators change, shown by domain list', async () => {
  const language = async (name: string) => {
    const db = openSqliteDb(path.join(root, 'data', 'directory.sqlite'))
    try {
      return (await db.all('SELECT language FROM domains WHERE name = $1', [name]))[0]?.language
    } finally {
      await db.close()
    }
  }
  const added = await cli('domain add lang.example --language fr')
  assert.equal(added.out.split('\n')[0], 'added domain lang.example (language fr-CA)')
  assert.equal(await language('lang.example'), 'fr-CA')
  assert.equal(
    (await cli('domain add plain-lang.example --language default')).out.split('\n')[0],
    'added domain plain-lang.example',
  )
  assert.equal(await language('plain-lang.example'), null)
  assert.match((await cli('domain list')).out, /^lang\.example\tlocal\tseparators \+ \(default\)\tlanguage fr-CA$/m)
  assert.equal(
    (await cli('domain set lang.example --separators -')).out,
    'lang.example: separators -, language fr-CA\n',
  )
  assert.equal((await cli('domain set lang.example --language en')).out, 'lang.example: separators -, language en\n')
  assert.equal((await cli('domain set lang.example --language default')).out, 'lang.example: separators -\n')
  assert.equal(await language('lang.example'), null)
  assert.deepEqual(await cli('domain set lang.example --language de'), {
    code: 1,
    out: '',
    err: 'language must be en or fr-CA, or empty for the server default\n',
  })
  assert.equal((await cli('domain set nowhere.example --language en')).err, 'no domain nowhere.example\n')
  const missing = await cli('domain set lang.example')
  assert.equal(missing.code, 2)
  assert.match(missing.err, /^domain set: --separators, --language or --dmarc-reports is required\n/)
  assert.match(
    (await cli('--help')).out,
    /domain set <name> \[--separators <chars>\|default\] \[--language <tag>\|default\]/,
  )
})

test('sessions lists a principal’s live sessions with the remember flag, the end and its reason, and no token', async () => {
  assert.equal((await cli('domain add sessions.example')).code, 0)
  assert.equal((await cli('user add erin@sessions.example --password-stdin', 'erin-password')).code, 0)
  assert.equal((await cli('sessions erin@sessions.example')).out, 'erin@sessions.example: no sessions\n')
  const db = openSqliteDb(path.join(root, 'data', 'directory.sqlite'))
  try {
    const DAY = 86_400_000
    const sessions = new SessionStore({
      kv: new SqlKeyValueStore(db),
      idleMs: 8 * 3_600_000,
      absoluteMs: 30 * DAY,
      rememberIdleMs: 30 * DAY,
      rememberAbsoluteMs: 180 * DAY,
    })
    const p = JSON.parse((await cli('resolve erin@sessions.example')).out) as { principal: { id: string } }
    const identity = {
      principal: p.principal.id as never,
      username: 'erin',
      credential: 'password' as const,
      mechanism: 'PASSWORD',
    }
    const phone = await sessions.create(identity, 'cookie', undefined, undefined, undefined, true)
    const laptop = await sessions.create(identity, 'cookie')
    const { out, code } = await cli('sessions erin@sessions.example')
    assert.equal(code, 0)
    const rows = out
      .trimEnd()
      .split('\n')
      .map((line) => line.split('\t'))
    assert.equal(rows.length, 2)
    const remembered = rows.find((r) => r[2] === 'remembered') as string[]
    const plain = rows.find((r) => r[2] === 'not remembered') as string[]
    const at = (cell: string | undefined) => Date.parse((cell as string).replace(/^[a-z]+ /, '').replace(/ \(.*$/, ''))
    assert.equal(remembered[1], 'cookie')
    assert.ok(Math.abs(at(remembered[5]) - (phone.session.createdAt + 30 * DAY)) < 1000)
    assert.match(remembered[5] as string, /\(idle\)$/)
    assert.ok(Math.abs(at(remembered[6]) - (phone.session.createdAt + 180 * DAY)) < 1000)
    assert.ok(Math.abs(at(plain[5]) - (laptop.session.createdAt + 8 * 3_600_000)) < 1000)
    assert.ok(Math.abs(at(plain[6]) - (laptop.session.createdAt + 30 * DAY)) < 1000)
    assert.doesNotMatch(out, /hks_/)
    assert.doesNotMatch(out, new RegExp(phone.token.slice(4, 24)))
    assert.equal((await cli('sessions nobody@sessions.example')).err, 'no principal nobody@sessions.example\n')
    assert.equal((await cli('sessions')).code, 2)
  } finally {
    db.close()
  }
})
