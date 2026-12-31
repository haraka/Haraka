exports.hook_init_master = function (next, server) {
  server.notes.count = 0
  next()
}

exports.hook_mail = function (next, connection) {
  server.notes.count++
  next(DENY, `message ${server.notes.count}`)
}
