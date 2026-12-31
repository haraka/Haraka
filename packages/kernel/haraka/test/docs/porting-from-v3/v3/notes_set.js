exports.hook_mail = function (next, connection) {
  connection.notes.greeted = true
  next()
}
