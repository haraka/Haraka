exports.hook_connect = function (next, connection) {
  connection.loginfo(this, 'checked')
  this.logwarn('checked')
  next()
}
