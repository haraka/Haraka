exports.hook_mail = function (next, connection) {
  connection.notes.greeted = true
  connection.transaction.notes.score = 5
  connection.transaction.results.add(this, { pass: 'ok' })
  connection.results.add(this, { fail: 'bad' })
  next()
}
