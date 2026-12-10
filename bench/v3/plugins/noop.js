'use strict'
// Benchmark-only: one no-op handler on every SMTP phase, copied N times for the "v3-compat no-op" plugin set.
exports.register = function () {
  for (const h of ['connect', 'ehlo', 'mail', 'rcpt', 'data', 'data_post']) this.register_hook(h, 'noop')
}
exports.noop = function (next) {
  next()
}
