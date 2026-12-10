// A drop-in for haraka-test-fixtures 1.7.2, built on the v4 compat layer: the Connection, Transaction, Plugin
// loader and logger are the ones v4 would run v3 plugins with.
import ResultStore from '@haraka/results'
import * as constants from '@haraka/constants'

import { Connection, createConnection } from '@haraka/legacy'
import { logger } from '@haraka/legacy'
import { Plugin } from '@haraka/legacy'
import { Transaction, createTransaction } from '@haraka/legacy'
import * as assertions from './assertions.ts'
import * as dns from './dns.ts'
import * as helpers from './helpers.ts'
import * as hooks from './hooks.ts'
import * as line_socket from './line_socket.ts'
import { stub as stubFn } from './stub.ts'
import * as util_hmailitem from './util_hmailitem.ts'

// Test files reference OK, DENY, ... at module top level before any Plugin exists.
constants.import(globalThis)

const fixtureLogger = Object.assign(logger, { deferred_logs: [] as unknown[] })
logger.add_log_methods(fixtureLogger, { name: 'test-fixture' })

const stub = Object.assign(stubFn, { stub: stubFn })

// The CJS entry of haraka-test-fixtures: suites read it untyped.
const fixtures: Record<string, unknown> = {
  results: ResultStore,
  result_store: ResultStore,
  connection: { Connection, createConnection },
  transaction: { Transaction, createTransaction },
  dns: { ...dns },
  helpers: { ...helpers },
  hooks: { ...hooks },
  assertions: { ...assertions },
  line_socket: { ...line_socket },
  logger: fixtureLogger,
  plugin: Plugin,
  stub,
  util_hmailitem: { ...util_hmailitem },
  ...helpers,
  ...hooks,
  ...assertions,
}

export { fixtures as 'module.exports' }
