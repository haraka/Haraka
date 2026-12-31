exports.hook_data_post = function (next, connection) {
  const transaction = connection.transaction
  transaction.notes.members = {
    'remote.ip': connection.remote.ip,
    'remote.port': connection.remote.port,
    'remote.host': connection.remote.host,
    'remote.is_private': connection.remote.is_private,
    'local.port': connection.local.port,
    'hello.host': connection.hello.host,
    relaying: connection.relaying,
    'tls.enabled': connection.tls.enabled,
    uuid: connection.uuid,
    'transaction.uuid': transaction.uuid,
    'mail_from.address': transaction.mail_from.address,
    'rcpt_to.address': transaction.rcpt_to[0].address,
    'rcpt_to.host': transaction.rcpt_to[0].host,
    'rcpt_to.user': transaction.rcpt_to[0].user,
    'header.get': transaction.header.get('X-A'),
    'header.get_all': transaction.header.get_all('X-A'),
    'header.get_decoded': transaction.header.get_decoded('Subject'),
    data_bytes: transaction.data_bytes,
    notes: connection.notes.greeted,
    'transaction.notes': transaction.notes.score,
    results: transaction.results.get('seed').pass,
    'connection.results': connection.results.get('seed').fail,
  }
  next()
}
