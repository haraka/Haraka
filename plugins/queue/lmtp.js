//queue/lmtp

let outbound
let domains

export function register() {
    this.load_lmtp_ini()
    outbound = this.haraka_require('outbound')
    domains = this.haraka_require('domains.mjs')
}

export function load_lmtp_ini() {
    this.cfg = this.config.get('lmtp.ini', () => {
        this.load_lmtp_ini()
    })
}

export function hook_route(next, hmail, route) {
    const { notes } = hmail.todo
    const wants = notes.get('queue.wants')
    // another plugin (qmail-deliverable, smtp_forward) chose where this mail goes, and its get_mx delivers it
    if ((wants && wants !== 'lmtp') || notes.get('queue.next_hop')) return next()

    const section = Object.hasOwn(this.cfg, route.domain) ? this.cfg[route.domain] : undefined
    const queued_here = notes.using_lmtp && !is_remote(hmail.todo)
    if (!section && !queued_here && domains.kind(route.domain) !== 'local') return next()

    const { host, port, path } = section ?? this.cfg.main
    next(OK, {
        relay: path ? { path } : { host: host ?? '127.0.0.1', port: port ?? 24 },
        transport: 'lmtp',
    })
}

// A plugin such as aliases lists the recipients it forwards to another server
function is_remote({ notes, rcpt_to }) {
    const remote = notes.remote_rcpts
    return !!remote && rcpt_to.every((rcpt) => remote.includes(rcpt.address))
}

export const hook_queue = (next, connection) => {
    const txn = connection?.transaction
    if (!txn) return next()

    const q_wants = txn.notes.get('queue.wants')

    if (q_wants && q_wants !== 'lmtp') return next()

    // routes this mail to LMTP even when its domain isn't in host_list
    txn.notes.using_lmtp = true
    outbound.send_trans_email(txn, next)
}
