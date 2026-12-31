// What haraka-plugin-zilter (EUPL-1.1+, not copied) reads from the rspamd results; see README.md
'use strict'

exports.register = function () {
  this.register_hook('queue', 'probe')
  this.register_hook('queue_outbound', 'probe')
}

exports.probe = function (next, connection) {
  const txn = connection.transaction
  const rspamd = txn.results.get('rspamd')
  const request = { spam_action: rspamd?.action, spam_score: rspamd?.score }
  if (rspamd?.symbols && typeof rspamd.symbols === 'object') {
    request.spam_symbols = Object.values(rspamd.symbols).map(({ name, score, metric_score }) => ({
      name,
      score,
      metric_score,
    }))
  }
  txn.results.add('zilter_reads', request)
  next()
}
