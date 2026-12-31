exports.hook_data_post = function (next, connection) {
  const subject = connection.transaction.header.get('Subject').toLowerCase()
  if (subject.includes('lottery')) return next(DENY, 'No lottery')
  next()
}
