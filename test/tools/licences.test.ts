import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { satisfies, SpdxError } from '../../tools/licences/spdx.ts'
import { installedPackages, licenceOf, type InstalledPackage } from '../../tools/licences/tree.ts'
import { allowedFor, buildRecord, check, loadPolicy, main, type Policy } from '../../tools/licences/check.ts'
import { Sink, tmpDir, writeTree } from '../support/tmp.ts'

const mit = new Set(['MIT', 'Apache-2.0'])
const ok = (id: string) => mit.has(id)

describe('SPDX expressions', () => {
  it('evaluates OR, AND, parentheses, WITH and the + suffix', () => {
    assert.equal(satisfies('MIT', ok), true)
    assert.equal(satisfies('GPL-3.0', ok), false)
    assert.equal(satisfies('(MIT OR GPL-3.0)', ok), true)
    assert.equal(satisfies('GPL-3.0 or MIT', ok), true)
    assert.equal(satisfies('MIT AND GPL-3.0', ok), false)
    assert.equal(satisfies('MIT AND (Apache-2.0 OR GPL-2.0)', ok), true)
    assert.equal(satisfies('Apache-2.0 WITH LLVM-exception', ok), true)
    assert.equal(satisfies('GPL-2.0 WITH Classpath-exception-2.0', ok), false)
    assert.equal(satisfies('Apache-2.0+', ok), true)
  })

  it('rejects malformed expressions', () => {
    for (const bad of ['', '(MIT', 'MIT OR', 'MIT WITH', 'MIT GPL-3.0', ') MIT']) {
      assert.throws(() => satisfies(bad, ok), SpdxError, bad)
    }
  })
})

describe('installed tree', () => {
  it('reads every manifest form', () => {
    assert.equal(licenceOf({ license: ' MIT ' }), 'MIT')
    assert.equal(licenceOf({ license: { type: 'ISC' } }), 'ISC')
    assert.equal(licenceOf({ licenses: [{ type: 'MIT' }] }), 'MIT')
    assert.equal(licenceOf({ licenses: [{ type: 'MIT' }, 'Apache-2.0'] }), '(MIT OR Apache-2.0)')
    assert.equal(licenceOf({ licenses: [{}] }), 'UNKNOWN')
    assert.equal(licenceOf({ license: '' }), 'UNKNOWN')
    assert.equal(licenceOf({}), 'UNKNOWN')
  })

  it('walks package-lock.json, nested and scoped packages, skips links, and takes uninstalled licences from the lock', () => {
    const root = tmpDir('lic')
    const lock = {
      packages: {
        '': { name: 'root' },
        'node_modules/a': { dev: true },
        'node_modules/@s/b': {},
        'node_modules/@s/b/node_modules/c': { devOptional: true },
        'node_modules/linked': { link: true },
        'node_modules/other-platform': { version: '1.2.3', license: 'MIT', dev: true },
        'node_modules/noname': {},
      },
    }
    writeTree(root, {
      'package-lock.json': JSON.stringify(lock),
      'node_modules/a/package.json': JSON.stringify({ name: 'a', version: '1.0.0', license: 'MIT' }),
      'node_modules/@s/b/package.json': JSON.stringify({ name: '@s/b', version: '2.0.0', license: 'GPL-3.0' }),
      'node_modules/@s/b/node_modules/c/package.json': JSON.stringify({ name: 'c', version: '3.0.0', license: 'ISC' }),
      'node_modules/noname/package.json': '{}',
    })
    assert.deepEqual(
      installedPackages(root).map((p) => [p.name, p.version, p.licence, p.dev]),
      [
        ['@s/b', '2.0.0', 'GPL-3.0', false],
        ['a', '1.0.0', 'MIT', true],
        ['c', '3.0.0', 'ISC', false],
        ['noname', '0.0.0', 'UNKNOWN', false],
        ['other-platform', '1.2.3', 'MIT', true],
      ],
    )
  })

  it('reads this repo', () => {
    const pkgs = installedPackages()
    assert.ok(pkgs.some((p) => p.name === 'typescript' && p.dev))
    assert.ok(!pkgs.some((p) => p.name.startsWith('@haraka/') && /^(packages|plugins)\//.test(p.path)))
  })
})

const pkg = (name: string, licence: string, dev = false): InstalledPackage => ({
  name,
  version: '1.0.0',
  licence,
  dev,
  path: `node_modules/${name}`,
})
const policy: Policy = {
  allow: ['MIT'],
  devOnly: ['Python-2.0'],
  exceptions: [
    { name: 'odd', licence: 'SEE LICENSE IN LICENSE', reason: 'MIT text in a file', reviewed: '2026-11-28' },
  ],
}

describe('policy', () => {
  it('allows dev-only licences only for dev packages, and exceptions only for the exact licence', () => {
    assert.equal(allowedFor(pkg('argparse', 'Python-2.0', true), policy), true)
    assert.equal(allowedFor(pkg('argparse', 'Python-2.0'), policy), false)
    assert.equal(allowedFor(pkg('odd', 'SEE LICENSE IN LICENSE'), policy), true)
    assert.equal(allowedFor(pkg('odd', 'SEE LICENSE IN COPYING'), policy), false)
    assert.equal(allowedFor(pkg('x', 'UNKNOWN'), policy), false)
  })

  it('reports disallowed, new and changed licences as errors, stale entries as warnings', () => {
    const findings = check([pkg('a', 'MIT'), pkg('b', 'GPL-3.0'), pkg('c', 'MIT'), pkg('d', 'MIT', true)], policy, {
      a: ['MIT'],
      b: ['GPL-3.0'],
      d: ['ISC'],
      old: ['MIT'],
    })
    assert.deepEqual(
      findings.map((f) => [f.kind, f.level, f.package, f.message.split(':')[0]]),
      [
        ['disallowed', 'error', 'b@1.0.0', 'licence "GPL-3.0" is not allowed (node_modules/b)'],
        ['new', 'error', 'c@1.0.0', 'new package'],
        ['changed', 'error', 'd@1.0.0 (dev)', 'licence changed from ISC to "MIT"'],
        ['stale-record', 'warn', 'old', 'recorded but not installed (npm run licences'],
        ['stale-exception', 'warn', 'odd', 'exception for "SEE LICENSE IN LICENSE" matches nothing installed'],
      ],
    )
  })

  it('records every licence seen per name', () => {
    assert.deepEqual(buildRecord([pkg('b', 'MIT'), pkg('a', 'ISC'), pkg('b', 'Apache-2.0'), pkg('b', 'MIT')]), {
      a: ['ISC'],
      b: ['Apache-2.0', 'MIT'],
    })
  })
})

describe('licences CLI', () => {
  const setup = (licence: string) => {
    const root = tmpDir('licmain')
    writeTree(root, {
      'package-lock.json': JSON.stringify({ packages: { 'node_modules/a': {} } }),
      'node_modules/a/package.json': JSON.stringify({ name: 'a', version: '1.0.0', license: licence }),
      'policy.json': JSON.stringify({ allow: ['MIT'], devOnly: [] }),
      'exceptions.json': '[]',
    })
    const args = [
      '--root',
      root,
      '--policy',
      `${root}/policy.json`,
      '--exceptions',
      `${root}/exceptions.json`,
      '--record',
      `${root}/record.json`,
    ]
    return { root, args }
  }

  it('fails on a new package, records it on --update, then passes', () => {
    const { root, args } = setup('MIT')
    const out = new Sink()
    assert.equal(main(args, out), 1)
    assert.match(out.text, /FAIL a@1\.0\.0: new package/)
    assert.equal(main([...args, '--update'], out), 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(`${root}/record.json`, 'utf8')), { a: ['MIT'] })
    assert.equal(main(args, out), 0)
    assert.match(out.text, /licences: 1 packages, 0 errors/)
  })

  it('refuses to record a disallowed licence', () => {
    const { root, args } = setup('AGPL-3.0')
    const out = new Sink()
    assert.equal(main([...args, '--update'], out), 1)
    assert.equal(fs.existsSync(`${root}/record.json`), false)
    assert.match(out.text, /"AGPL-3\.0" is not allowed/)
  })

  it('loads the repo policy', () => {
    const repo = loadPolicy('licences.policy.json', 'licences.exceptions.json')
    assert.ok(repo.allow.includes('MIT'))
    assert.ok(!repo.allow.includes('MPL-2.0'))
    assert.deepEqual(repo.devOnly, ['Python-2.0', 'CC-BY-4.0'])
  })
})
