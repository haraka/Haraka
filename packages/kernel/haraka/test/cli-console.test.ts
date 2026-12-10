import assert from 'node:assert/strict'
import { test } from 'node:test'
import { routeConsole, runsServer } from '../src/cli-console.ts'

test('only `-c <dir>` alone runs the server', () => {
  for (const argv of [['-c', 'x'], ['--config', 'x'], ['--config=x'], ['-cx']])
    assert.equal(runsServer(argv), true, argv.join(' '))
  for (const argv of [
    [],
    ['--qstat', '-c', 'x'],
    ['explain', 'id', '-c', 'x'],
    ['-t', 'p', '-c', 'x'],
    ['mcp'],
    ['-c'],
  ])
    assert.equal(runsServer(argv), false, argv.join(' '))
})

test('a command gets a console on stderr; the server keeps its own', () => {
  const own = globalThis.console
  try {
    routeConsole(['-c', 'x'])
    assert.equal(globalThis.console, own)
    routeConsole(['--qstat', '-c', 'x'])
    assert.notEqual(globalThis.console, own)
  } finally {
    globalThis.console = own
  }
})
