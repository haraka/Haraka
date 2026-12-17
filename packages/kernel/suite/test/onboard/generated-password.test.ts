import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { createLogger } from 'haraka/core'
import { authConfigSchema, openDirectory } from '#auth'
import { quickstart } from '../../src/bundle/index.ts'
import { hasGeneratedPassword } from '../../src/onboard/index.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-generated-password-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const seams = {
  certificate: () => ({ key: '', cert: '' }),
  dns: null,
  out: () => {},
  buildUi: async () => ({ built: [], notices: [] }),
}

async function directoryOf(root: string) {
  const ini = fs.readFileSync(path.join(root, 'config', 'auth.ini'), 'utf8')
  const secret = /^secret_key=(\S+)$/m.exec(ini)?.[1] as string
  const cfg = authConfigSchema['~standard'].validate({
    main: { secret_key: secret },
    directory: { backend: 'sqlite', path: path.join(root, 'data', 'directory.sqlite') },
  }) as { value: Parameters<typeof openDirectory>[0] }
  return openDirectory(cfg.value, root, createLogger({ sinks: [] }, { scope: 'boot' }), {})
}

test("the admin keeps quickstart's generated password until it sets one; a given password is not generated", async () => {
  const root = path.join(tmp, 'generated')
  await quickstart({ domain: 'example.test', dir: root, passwordFile: path.join(tmp, 'pw') }, seams)
  const dir = await directoryOf(root)
  try {
    const admin = (await dir.directory.lookup('admin@example.test'))?.id as NonNullable<
      Awaited<ReturnType<typeof dir.directory.lookup>>
    >['id']
    const signal = new AbortController().signal
    assert.equal(await hasGeneratedPassword(root, dir.directory, admin, signal), true)
    const other = await dir.directory.admin?.upsertPrincipal({
      kind: 'individual',
      name: 'bob@example.test',
      tenant: null,
      account: null,
      emails: ['bob@example.test'],
      disabled: false,
      members: [],
      roles: ['operator'],
    })
    assert.equal(await hasGeneratedPassword(root, dir.directory, other?.id as typeof admin, signal), false)
    await dir.directory.admin?.setPassword(admin, 'a-password-of-my-own')
    assert.equal(await hasGeneratedPassword(root, dir.directory, admin, signal), false)
  } finally {
    await dir.close()
  }
  const given = path.join(tmp, 'given')
  await quickstart({ domain: 'example.test', dir: given, password: 'chosen-password-1' }, seams)
  assert.equal(fs.existsSync(path.join(given, 'data', 'generated-password.json')), false)
})
