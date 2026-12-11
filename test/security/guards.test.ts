import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { createConfigLoader, envName } from '@haraka/config/schema'
import { jsonNotes } from '../../packages/kernel/haraka/src/queue-default.ts'
import { projectConfig } from '../../packages/kernel/haraka/src/v3/connection.ts'
import { applyPatch as jmapApplyPatch } from '../../packages/kernel/suite/src/jmap/standard.ts'
import {
  applyPatch as groupwareApplyPatch,
  setIfAbsent as groupwareSetIfAbsent,
} from '../../packages/kernel/suite/src/groupware/codec/patch.ts'
import { applyPatch as mtaHooksApplyPatch } from '../../packages/kernel/haraka/src/external/mtahooks/patch.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'ui' || entry.name === 'ui-dist') {
      continue
    }
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) collectSourceFiles(full, out)
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

function allSrcFiles(): string[] {
  const roots = [path.join(REPO_ROOT, 'packages'), path.join(REPO_ROOT, 'plugins')]
  const files: string[] = []
  for (const r of roots) {
    for (const f of collectSourceFiles(r)) {
      const rel = path.relative(REPO_ROOT, f)
      if (/^(?:packages\/[^/]+\/[^/]+|plugins\/[^/]+)\/src\//.test(rel)) files.push(f)
    }
  }
  return files.sort()
}

describe('repo-wide security guards', () => {
  it('forbids unsafe two-argument new URL(req.url, base) in HTTP servers', () => {
    const offenders: string[] = []
    // Two-arg `new URL(req.url, base)` lets `//evil/path` or `http://evil/path` replace the server origin
    const unsafePattern = /\bnew\s+URL\s*\(\s*(?:req|request)\.url(?:\s*\?\?\s*['"][^'"]*['"])?\s*,/
    for (const file of allSrcFiles()) {
      const lines = readFileSync(file, 'utf8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        if (unsafePattern.test(lines[i] as string)) {
          offenders.push(`${path.relative(REPO_ROOT, file)}:${i + 1}: ${(lines[i] as string).trim()}`)
        }
      }
    }
    assert.deepEqual(
      offenders,
      [],
      `Found unsafe two-argument new URL(req.url, base) calls (use parseRequestUrl / origin-bound resolution):\n${offenders.join('\n')}`,
    )
  })

  it('requires restrictive permissions (0o600 / 0o700) for every Unix-socket server.listen()', () => {
    const offenders: string[] = []
    let checked = 0
    for (const file of allSrcFiles()) {
      const text = readFileSync(file, 'utf8')
      // Match `server.listen(socketPath, ...)` where the first argument is a socket path variable, not TCP options
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] as string
        if (!/\bserver\.listen\s*\(\s*[^,{)]*(?:sock|path)/i.test(line)) continue
        checked++
        const hasRestrictiveMode = /chmod(?:Sync)?\s*\([^)]*0o600\b/.test(text) || /0o700\b/.test(text)
        if (!hasRestrictiveMode) {
          offenders.push(`${path.relative(REPO_ROOT, file)}:${i + 1}: ${line.trim()}`)
        }
      }
    }
    assert.ok(checked >= 2, `expected at least 2 Unix-socket listeners, found ${checked}`)
    assert.deepEqual(
      offenders,
      [],
      `Unix-socket listeners missing restrictive 0o600/0o700 permissions:\n${offenders.join('\n')}`,
    )
  })

  it('rejects or ignores __proto__, constructor, and prototype across all JSON patchers and config mergers', async (t) => {
    const FORBIDDEN = ['__proto__', 'constructor', 'prototype'] as const
    const assertCleanPrototype = (label: string) => {
      assert.equal('polluted' in {}, false, `${label} polluted Object.prototype`)
      assert.equal(
        Object.hasOwn(Object.prototype, 'polluted'),
        false,
        `${label} added own property to Object.prototype`,
      )
    }

    // 1. JMAP applyPatch (RFC 8620 PatchObject) — must reject every forbidden segment
    for (const key of FORBIDDEN) {
      const patches: Record<string, unknown>[] = [
        JSON.parse(`{"${key}": {"polluted": true}}`) as Record<string, unknown>,
        { [`${key}/polluted`]: true },
        { [`nested/${key}/polluted`]: true },
        { 'constructor/prototype/polluted': true },
      ]
      for (const patch of patches) {
        assert.throws(
          () => jmapApplyPatch({ nested: {} }, patch),
          `JMAP applyPatch must reject ${JSON.stringify(patch)}`,
        )
        assertCleanPrototype(`jmap:${key}`)
      }
    }

    // 2. MTA Hooks applyPatch (RFC 6902 JSON Patch) — must reject every forbidden path segment
    for (const key of FORBIDDEN) {
      const ops = [
        [{ op: 'add' as const, path: `/${key}/polluted`, value: true }],
        [{ op: 'replace' as const, path: `/${key}`, value: { polluted: true } }],
        [{ op: 'add' as const, path: `/nested/${key}/polluted`, value: true }],
        [{ op: 'add' as const, path: '/constructor/prototype/polluted', value: true }],
      ]
      for (const patch of ops) {
        assert.throws(
          () => mtaHooksApplyPatch({ nested: {} }, patch),
          `MTA Hooks applyPatch must reject ${JSON.stringify(patch)}`,
        )
        assertCleanPrototype(`mtahooks:${key}`)
      }
    }

    // 3. Groupware applyPatch / setIfAbsent (RFC 8984 JSCalendar PatchObject) — must reject or ignore
    for (const key of FORBIDDEN) {
      const patches: Record<string, unknown>[] = [
        JSON.parse(`{"${key}": {"polluted": true}}`) as Record<string, unknown>,
        { [`${key}/polluted`]: true },
        { [`nested/${key}/polluted`]: true },
        { 'constructor/prototype/polluted': true },
      ]
      for (const patch of patches) {
        assert.throws(
          () => groupwareApplyPatch({ nested: {} }, patch),
          `Groupware applyPatch must reject ${JSON.stringify(patch)}`,
        )
        assertCleanPrototype(`groupware:${key}`)
      }
      groupwareSetIfAbsent({ nested: {} }, `${key}/polluted`, true)
      groupwareSetIfAbsent({ nested: {} }, 'constructor/prototype/polluted', true)
      assertCleanPrototype(`groupware-setIfAbsent:${key}`)
    }

    const v3Root = mkdtempSync(path.join(os.tmpdir(), 'haraka-v4-guards-'))
    t.after(() => rmSync(v3Root, { recursive: true, force: true }))
    mkdirSync(path.join(v3Root, 'config'))
    const v3Config = projectConfig().module_config(v3Root)

    // 4. Config loads (ref resolution, env override merge / setPath) — must never pollute
    const anySchema = {
      '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) },
    } as const
    const silent = { child: () => silent, info() {}, warn() {}, error() {} }
    for (const key of FORBIDDEN) {
      const payload = JSON.parse(`{"${key}": {"polluted": true}}`) as Record<string, unknown>
      const paths = [
        [key, 'polluted'],
        ['nested', key, 'polluted'],
        ['constructor', 'prototype', 'polluted'],
      ]
      const x = { ...payload, nested: { ...payload, safe: 'no' }, constructor: { prototype: { polluted: false } } }
      const loader = createConfigLoader({ kind: 'objects', objects: { x }, env: true }, silent, {
        env: Object.fromEntries([...paths, ['nested', 'safe']].map((p) => [envName('x', p), 'true'])),
      })
      const loaded = (await loader.load('x', anySchema)).current().value as Record<string, Record<string, unknown>>
      await loader.close()
      assert.equal(loaded.nested?.safe, 'true')
      assert.equal(Object.hasOwn(loaded, key), false)
      assertCleanPrototype(`config:${key}`)

      // 5. The v3 config API (config.get of a JSON or ini file) and queue jsonNotes — must strip forbidden keys and
      // never pollute
      const n = FORBIDDEN.indexOf(key)
      writeFileSync(path.join(v3Root, 'config', `p${n}.json`), JSON.stringify(payload))
      writeFileSync(path.join(v3Root, 'config', `p${n}.ini`), `[${key}]\npolluted=true\n[main]\n${key}=1\n`)
      for (const got of [v3Config.get(`p${n}.json`), v3Config.get(`p${n}.ini`)]) {
        assert.equal(Object.hasOwn(got, key), false)
        assert.equal(Object.hasOwn(got.main ?? {}, key), false)
        assert.ok([null, Object.prototype].includes(Object.getPrototypeOf(got)))
      }
      assertCleanPrototype(`legacy-config:${key}`)
      const noted = jsonNotes(payload) as Record<string, unknown>
      assert.equal(Object.hasOwn(noted, key), false)
      assertCleanPrototype(`legacy-notes:${key}`)
    }
  })

  it('the v3 config API refuses a relative name that escapes the config directory', async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'haraka-v4-guards-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(path.join(root, 'config'))
    writeFileSync(path.join(root, 'secret.ini'), '[main]\nkey=leaked\n')
    const v3 = projectConfig()
    for (const cfg of [v3, v3.module_config(root), v3.module_config(root, path.join(root, 'site'))]) {
      for (const args of [
        ['../secret.ini'],
        ['../secret.ini', 'ini'],
        ['../secret.ini', { no_watch: true }],
        ['a/../../x'],
      ]) {
        assert.throws(() => cfg.get(...args), /escapes the config directory/, `get(${JSON.stringify(args)})`)
      }
      await assert.rejects(cfg.getDir('..'), /escapes the config directory/)
      await new Promise<void>((resolve) =>
        cfg.getDir('..', (err: Error | null) => {
          assert.match(String(err), /escapes the config directory/)
          resolve()
        }),
      )
    }
  })

  it('requires every createInflateRaw() in src/ to enforce a decompression ratio/size guard', () => {
    const offenders: string[] = []
    let checked = 0
    for (const file of allSrcFiles()) {
      const text = readFileSync(file, 'utf8')
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] as string
        if (!/\bcreateInflate(?:Raw)?\s*\(/.test(line)) continue
        checked++
        const hasGuard = /maxInflateRatio|decompression bomb/i.test(text)
        if (!hasGuard) {
          offenders.push(`${path.relative(REPO_ROOT, file)}:${i + 1}: ${line.trim()}`)
        }
      }
    }
    assert.ok(checked >= 1, `expected at least 1 createInflateRaw() in src/, found ${checked}`)
    assert.deepEqual(
      offenders,
      [],
      `Found unguarded zlib.createInflateRaw() calls without decompression bomb bounds:\n${offenders.join('\n')}`,
    )
  })
})
