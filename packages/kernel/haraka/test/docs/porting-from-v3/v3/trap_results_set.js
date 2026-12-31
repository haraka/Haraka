exports.hook_mail = function (next, connection) {
  connection.results.add(this, { pass: 'known' })
  next()
}
