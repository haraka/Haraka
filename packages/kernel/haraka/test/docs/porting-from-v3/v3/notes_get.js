exports.hook_rcpt = function (next, connection) {
  if (connection.notes.greeted === true) return next(DENY, 'Already greeted')
  next()
}
