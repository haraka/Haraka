'use strict'
// Benchmark-only queue plugin: reads the whole message_stream, discards it, returns OK.
const { Writable } = require('node:stream')
exports.hook_queue = function (next, connection) {
  const txn = connection?.transaction
  if (!txn) return next()
  let bytes = 0
  const sink = new Writable({
    write(chunk, enc, cb) {
      bytes += chunk.length
      cb()
    },
  })
  sink.on('finish', () => next(OK, `drained ${bytes}`))
  txn.message_stream.pipe(sink)
}
