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

const fixtureLogger: typeof logger & { deferred_logs: unknown[] } = Object.assign(logger, { deferred_logs: [] })
logger.add_log_methods(fixtureLogger, { name: 'test-fixture' })

const stub = Object.assign(stubFn, { stub: stubFn })

const connection = { Connection, createConnection }
const transaction = { Transaction, createTransaction }
const dnsFixture = { ...dns }
const helpersFixture = { ...helpers }
const hooksFixture = { ...hooks }
const assertionsFixture = { ...assertions }
const lineSocket = { ...line_socket }
const hmailItem = { ...util_hmailitem }

// The CJS entry of haraka-test-fixtures: suites read it untyped.
const fixtures: Record<string, unknown> = {
  results: ResultStore,
  result_store: ResultStore,
  connection,
  transaction,
  dns: dnsFixture,
  helpers: helpersFixture,
  hooks: hooksFixture,
  assertions: assertionsFixture,
  line_socket: lineSocket,
  logger: fixtureLogger,
  plugin: Plugin,
  stub,
  util_hmailitem: hmailItem,
  ...helpers,
  ...hooks,
  ...assertions,
}

export { fixtures as 'module.exports' }
// @haraka/test-fixtures 2 is an ES module: its suites import these names
export {
  ResultStore as results,
  ResultStore as result_store,
  connection,
  transaction,
  dnsFixture as dns,
  helpersFixture as helpers,
  hooksFixture as hooks,
  assertionsFixture as assertions,
  lineSocket as line_socket,
  fixtureLogger as logger,
  Plugin as plugin,
  stub,
}
export { callHook, getResult, makeConnection, makePlugin } from './helpers.ts'
export {
  callConnect,
  callData,
  callDataPost,
  callDisconnect,
  callEhlo,
  callHelo,
  callMail,
  callQueue,
  callQueueOk,
  callRcpt,
  callRcptOk,
} from './hooks.ts'
export * from './assertions.ts'
