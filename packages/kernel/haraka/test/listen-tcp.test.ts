import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { it } from 'node:test'

const repo = path.resolve(import.meta.dirname, '../../../..')

/**
 * Under `nodes > 0` on Linux each worker binds every port itself with SO_REUSEPORT; one listener that binds on its own
 * ends every worker after the first with EADDRINUSE. So every TCP listener binds through `haraka/wire` `listenTcp`;
 * unix sockets (`socketPath`) are per process and exempt.
 */
it('every TCP listener in package sources binds through listenTcp', () => {
  const direct: string[] = []
  for (const file of fs.globSync(['packages/*/*/src/**/*.ts', 'plugins/*/src/**/*.ts'], { cwd: repo })) {
    if (file === path.join('packages', 'kernel', 'haraka', 'src', 'wire', 'socket-driver.ts')) continue
    const lines = fs.readFileSync(path.join(repo, file), 'utf8').split('\n')
    lines.forEach((line, i) => {
      // `wire.listen` is the WireDriver and `server.listen()` the Server: both end in listenTcp
      if (/\.listen\((?!socketPath)/.test(line) && !/\bwire\.listen\(|\bserver\.listen\(\)/.test(line))
        direct.push(`${file}:${i + 1}: ${line.trim()}`)
    })
  }
  assert.deepEqual(direct, [])
})
