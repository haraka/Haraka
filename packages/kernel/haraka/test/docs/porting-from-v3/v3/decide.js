exports.hook_rcpt = function (next, connection, params) {
  const user = params[0].user
  if (user === 'deny') return next(DENY, 'No')
  if (user === 'soft') return next(DENYSOFT, 'Later')
  if (user === 'bye') return next(DENYDISCONNECT, 'Goodbye')
  if (user === 'softbye') return next(DENYSOFTDISCONNECT, 'Back later')
  if (user === 'ok') return next(OK)
  next()
}
