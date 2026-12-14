import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { domains, Plugin } from '../../src/v3/index.ts'

describe("domains.mjs (haraka_require('domains.mjs'))", () => {
  afterEach(() => domains.useHostList(null))

  it('is local for a domain the server lists, else null', () => {
    domains.useHostList((d) => d === 'example.com')
    assert.equal(domains.kind('example.com'), 'local')
    assert.equal(domains.kind('example.net'), null)
    assert.equal(domains.kind(''), null)
    assert.equal(domains.kind(undefined), null)
  })

  it("without a server, reads the install's config/host_list and host_list_regex, as v3 did", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-v3-domains-'))
    t.after(() => {
      delete process.env.HARAKA_TEST_ROOT
      fs.rmSync(root, { recursive: true, force: true })
    })
    fs.mkdirSync(path.join(root, 'config'))
    fs.writeFileSync(path.join(root, 'config', 'host_list'), 'listed.test\n^mx[0-9]+\\.re\\.test$\n^(bad$\n')
    fs.writeFileSync(path.join(root, 'config', 'host_list_regex'), '.*\\.old\\.test\n')
    process.env.HARAKA_TEST_ROOT = root
    assert.equal(domains.kind('Listed.test.'), 'local')
    assert.equal(domains.kind('mx2.re.test'), 'local')
    assert.equal(domains.kind('a.old.test'), 'local')
    assert.equal(domains.kind('example.com'), null)
  })

  it('is what a v3 plugin gets from haraka_require', () => {
    assert.equal(Plugin.prototype.haraka_require.call({}, 'domains.mjs'), domains)
  })
})
