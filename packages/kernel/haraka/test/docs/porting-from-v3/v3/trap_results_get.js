exports.hook_mail = function (next, connection) {
  const known = connection.results.has('trap_results_set', 'pass', 'known')
  if (known) return next(DENY, 'seen before')
  next()
}
