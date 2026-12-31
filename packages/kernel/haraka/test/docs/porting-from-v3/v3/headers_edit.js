exports.hook_data_post = function (next, connection) {
  const transaction = connection.transaction
  transaction.add_header('X-End', '1')
  transaction.add_leading_header('X-Top', '1')
  transaction.header.add('X-Header-Add', '1')
  transaction.remove_header('X-Old')
  next()
}
