exports.register = function () {
  this.recent = new Set()
  this.register_hook('mail', 'once_per_sender')
}

exports.once_per_sender = function (next, connection, params) {
  const sender = params[0].address
  if (this.recent.has(sender)) return next(DENY, 'Seen before')
  this.recent.add(sender)
  next()
}
