exports.hook_data_post = function (next, connection) {
  for (const rcpt of connection.transaction.rcpt_to) {
    rcpt.user = rcpt.user.replace(/\+.*$/, '')
  }
  next()
}
