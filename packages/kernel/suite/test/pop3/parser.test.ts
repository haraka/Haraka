import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseCommand } from '../../src/pop3/parser.ts'

const command = (line: string) => {
  const r = parseCommand(line)
  assert.ok(r.ok, `${line}: ${JSON.stringify(r)}`)
  return r.command
}
const error = (line: string) => {
  const r = parseCommand(line)
  assert.ok(!r.ok, `${line} parsed`)
  return r.error
}

describe('parseCommand', () => {
  it('reads keywords case-insensitively', () => {
    assert.deepEqual(command('stat'), { name: 'STAT' })
    assert.deepEqual(command('Quit'), { name: 'QUIT' })
    for (const name of ['CAPA', 'STLS', 'NOOP', 'RSET', 'LAST']) assert.deepEqual(command(name), { name })
  })

  it('USER takes the rest of the line; PASS keeps its spaces (RFC 1939 §7)', () => {
    assert.deepEqual(command('USER alice'), { name: 'USER', user: 'alice' })
    assert.deepEqual(command('USER  alice smith '), { name: 'USER', user: 'alice smith' })
    assert.deepEqual(command('PASS two words '), { name: 'PASS', password: 'two words ' })
    assert.equal(error('USER').kind, 'syntax')
    assert.equal(error('PASS ').kind, 'syntax')
  })

  it('LIST and UIDL take an optional message number', () => {
    assert.deepEqual(command('LIST'), { name: 'LIST', msg: null })
    assert.deepEqual(command('LIST 3'), { name: 'LIST', msg: 3 })
    assert.deepEqual(command('UIDL 12'), { name: 'UIDL', msg: 12 })
    for (const bad of ['LIST 0', 'LIST -1', 'LIST x', 'UIDL 1 2', 'LIST 01', 'LIST 12345678901'])
      assert.equal(error(bad).kind, 'syntax', bad)
  })

  it('RETR, DELE and TOP need their numbers', () => {
    assert.deepEqual(command('RETR 1'), { name: 'RETR', msg: 1 })
    assert.deepEqual(command('dele 2'), { name: 'DELE', msg: 2 })
    assert.deepEqual(command('TOP 1 0'), { name: 'TOP', msg: 1, lines: 0 })
    assert.deepEqual(command('TOP  1  10'), { name: 'TOP', msg: 1, lines: 10 })
    for (const bad of ['RETR', 'DELE 0', 'TOP 1', 'TOP 1 x', 'TOP 0 1', 'TOP 1 2 3'])
      assert.equal(error(bad).kind, 'syntax', bad)
  })

  it('AUTH: bare, a mechanism, and an initial response where = is empty (RFC 5034 §4)', () => {
    assert.deepEqual(command('AUTH'), { name: 'AUTH', mechanism: null, initial: null })
    assert.deepEqual(command('auth plain'), { name: 'AUTH', mechanism: 'PLAIN', initial: null })
    assert.deepEqual(command('AUTH PLAIN AGFsaWNl'), { name: 'AUTH', mechanism: 'PLAIN', initial: 'AGFsaWNl' })
    assert.deepEqual(command('AUTH PLAIN ='), { name: 'AUTH', mechanism: 'PLAIN', initial: '' })
    assert.equal(error('AUTH PLAIN a b').kind, 'syntax')
    assert.equal(error('AUTH PL@IN').kind, 'syntax')
  })

  it('APOP parses so the session can refuse it', () => {
    assert.deepEqual(command('APOP alice 0123456789abcdef'), { name: 'APOP' })
  })

  it('arguments to argument-less commands and unknown keywords are errors', () => {
    assert.deepEqual(error('STAT 1'), { kind: 'syntax', keyword: 'STAT', message: 'STAT takes no arguments' })
    assert.deepEqual(error('XYZZY 1'), { kind: 'unknown-command', keyword: 'XYZZY', message: 'unknown command' })
    assert.equal(error('').keyword, '')
  })
})
