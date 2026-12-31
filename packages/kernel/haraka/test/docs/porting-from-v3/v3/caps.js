exports.hook_capabilities = function (next, connection) {
  connection.capabilities.push('X-CUSTOM')
  next()
}
