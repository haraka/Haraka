const { Writable } = require('node:stream')

exports.hook_data_post = function (next, connection) {
  const chunks = []
  const sink = new Writable({
    write(chunk, encoding, done) {
      chunks.push(chunk)
      done()
    },
  })
  sink.on('finish', () => next(DENY, JSON.stringify(Buffer.concat(chunks).toString())))
  connection.transaction.message_stream.pipe(sink, { line_endings: '\n', skip_headers: true })
}
