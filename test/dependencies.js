import assert from 'node:assert/strict'
import fs from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { describe, it } from 'node:test'

const root = path.resolve(import.meta.dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

const installed = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...builtinModules,
    // loaded in a try/catch, or by an opt-in plugin, when the user installs them
    'express',
    'ws',
    'toobusy-js',
    'v8-profiler',
])

function* sources(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = path.join(dir, entry.name)
        if (entry.isDirectory()) yield* sources(rel)
        else if (/\.(c|m)?js$/.test(entry.name) || dir === 'bin') yield rel
    }
}

const shipped = [
    ...pkg.files.filter((f) => /\.(c|m)?js$/.test(f)),
    ...['bin', 'outbound', 'plugins'].flatMap((dir) => [...sources(dir)]),
]

const specifier_re = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"\s]+)['"]/g

const packageName = (spec) =>
    spec
        .split('/')
        .slice(0, spec.startsWith('@') ? 2 : 1)
        .join('/')

// devDependencies are absent from a production install, so a package that
// arrives only through one of them (or transitively) fails at runtime
describe('dependencies', () => {
    it('every package shipped code imports is a dependency', () => {
        const missing = []
        for (const file of shipped) {
            const src = fs.readFileSync(path.join(root, file), 'utf8')
            for (const [, spec] of src.matchAll(specifier_re)) {
                if (/^(\.|\/|node:)/.test(spec)) continue
                if (!installed.has(packageName(spec))) missing.push(`${file}: ${spec}`)
            }
        }
        assert.deepEqual(missing, [])
    })
})
