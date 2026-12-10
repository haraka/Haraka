import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { createConnection, HookRunner, logger, runPhase } from '@haraka/legacy'
import { assertLineIds, assertLogIds, LogCapture, writerSource } from '../../../../tools/log-ids/index.ts'

type Log = (...args: unknown[]) => void

const sink = logger.sink
const level = logger.loglevel
const format = logger.format
afterEach(() => {
  logger.sink = sink
  logger.loglevel = level
  logger.set_format(format)
})

function capture() {
  const source = writerSource('legacy')
  logger.sink = (line) => source.write(`${line}\n`)
  logger.set_loglevel('INFO')
  return new LogCapture([source])
}

describe('legacy logging carries the connection or transaction id (00 §3.2.14)', () => {
  for (const fmt of ['DEFAULT', 'JSON', 'LOGFMT']) {
    it(`v3 plugin calls without the connection, sync and from a callback (${fmt})`, async () => {
      const cap = capture()
      logger.set_format(fmt)
      const plugin: Record<string, unknown> & { name: string; timeout: number; loginfo: Log; logerror: Log } = {
        name: 'idtest',
        timeout: 0,
        loginfo: () => {},
        logerror: () => {},
        hook_mail(next: () => void) {
          plugin.loginfo('sync, no connection')
          setTimeout(() => {
            plugin.loginfo('async, no connection')
            plugin.logerror(new Error('stack\nlines'))
            next()
          }, 1)
        },
      }
      delete (plugin as Partial<typeof plugin>).loginfo
      delete (plugin as Partial<typeof plugin>).logerror
      logger.add_log_methods(plugin, 'idtest')
      plugin.loginfo('at boot, outside any session')
      const conn = createConnection()
      cap.sessionStart(conn.uuid)
      conn.loginfo('with the connection')
      conn.init_transaction()
      cap.txnStart(conn.uuid, 1)
      const runner = new HookRunner()
      runner.register('mail', plugin as never, 'hook_mail')
      await runPhase(runner, 'mail', conn as never, ['a@b.test'])
      conn.transaction.loginfo('with the transaction')
      cap.txnEnd(conn.uuid, 1)
      cap.sessionEnd(conn.uuid)
      cap.stop()
      assertLogIds(cap)
      assertLineIds(cap, /no connection/, { conn: conn.uuid, txn: 1 })
      assert.ok(cap.lines.some((l) => /boot/.test(l) && /outside any session/.test(l)))
    })
  }
})
