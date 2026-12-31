// What haraka-plugin-wildduck (and its forks) read from other plugins' results; see README.md
'use strict'

const blacklist = ['BAYES_SPAM']

// plugin-wildduck rspamdSymbols / checkRspamdBlacklist: `rspamd.symbols` is a map of symbol name to score (or to { score })
function scoredSymbols(rspamd) {
  const symbols = (rspamd && rspamd.symbols) || rspamd
  if (!symbols) return []
  const out = []
  for (const key of Object.keys(symbols)) {
    const v = symbols[key]
    const score = typeof v === 'number' ? v : v && typeof v.score === 'number' ? v.score : undefined
    if (score) out.push({ key, score })
  }
  return out
}

function blacklisted(rspamd) {
  const symbols = (rspamd && rspamd.symbols) || rspamd
  if (!symbols) return false
  for (const key of blacklist) {
    if (!(key in symbols)) continue
    const v = symbols[key]
    const score = typeof v === 'number' ? v : v && typeof v.score === 'number' ? v.score : undefined
    if (score && score > 0) return key
  }
  return false
}

exports.register = function () {
  this.register_hook('queue', 'probe')
  this.register_hook('queue_outbound', 'probe')
}

exports.probe = function (next, connection) {
  const txn = connection.transaction
  const rspamd = txn.results.get('rspamd')
  const tls = connection.results.get('tls')
  txn.results.add('wildduck_reads', {
    spam_score: rspamd ? rspamd.score : '',
    spam_action: rspamd ? rspamd.action : '',
    spam_tests: scoredSymbols(rspamd).map((s) => s.key),
    blacklisted: blacklisted(rspamd),
    tls: tls && tls.enabled ? tls.cipher : false,
  })
  next()
}
