exports.hook_rcpt = function (next, connection, params) {
  if (params[0].address === 'blocked@example.com') return next(DENY, 'Blocked')
  next()
}
