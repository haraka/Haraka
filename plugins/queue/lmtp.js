//queue/lmtp

'use strict'

let outbound
let domains

exports.register = function () {
    this.load_lmtp_ini()
    outbound = this.haraka_require('outbound')
    domains = this.haraka_require('domains.mjs')
}

exports.load_lmtp_ini = function () {
    this.cfg = this.config.get('lmtp.ini', () => {
        this.load_lmtp_ini()
    })
}

exports.hook_route = function (next, hmail, route) {
    const section = Object.hasOwn(this.cfg, route.domain) ? this.cfg[route.domain] : undefined
    if (!section && domains.kind(route.domain) !== 'local') return next()

    const { host, port, path } = section ?? this.cfg.main
    next(OK, {
        relay: path ? { path } : { host: host ?? '127.0.0.1', port: port ?? 24 },
        transport: 'lmtp',
    })
}

exports.hook_queue = (next, connection) => {
    const txn = connection?.transaction
    if (!txn) return next()

    const q_wants = txn.notes.get('queue.wants')

    if (q_wants && q_wants !== 'lmtp') return next()

    outbound.send_trans_email(txn, next)
}
