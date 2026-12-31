exports.hook_mail = function (next, connection) {
  next(DENY, JSON.stringify([connection.notes.auth_user, connection.notes.auth_method]))
}
