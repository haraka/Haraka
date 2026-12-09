//queue/lmtp

'use strict'

let outbound

exports.register = function () {
    this.load_lmtp_ini()
    outbound = this.haraka_require('outbound')
}

exports.load_lmtp_ini = function () {
    this.cfg = this.config.get('lmtp.ini', () => {
        this.load_lmtp_ini()
    })
}

// LMTP delivers to local mailboxes: a domain in config/host_list, or one with its own section
exports.hook_route = function (next, hmail, route) {
    const section = Object.hasOwn(this.cfg, route.domain) ? this.cfg[route.domain] : undefined
    if (route.class !== 'local' && !section) return next()

    const { host, port, path } = section ?? this.cfg.main
    route.relay = path ? { path } : { host: host ?? '127.0.0.1', port: port ?? 24 }
    route.transport = 'lmtp'
    next()
}

exports.hook_queue = (next, connection) => {
    const txn = connection?.transaction
    if (!txn) return next()

    const q_wants = txn.notes.get('queue.wants')

    if (q_wants && q_wants !== 'lmtp') return next()

    outbound.send_trans_email(txn, next)
}
