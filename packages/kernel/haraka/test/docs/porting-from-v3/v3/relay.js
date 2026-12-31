exports.hook_connect = function (next, connection) {
  connection.relaying = true
  next()
}
