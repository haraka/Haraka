exports.hook_data_post = function (next, connection) {
  const subject = connection.transaction.header.get('Subject')
  if (subject.includes('lottery')) next(DENY, 'No lottery')
  next()
}
