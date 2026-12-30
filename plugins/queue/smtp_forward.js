// Forward to an SMTP server
// Opens the connection to the ongoing SMTP server at queue time
// and passes back any errors seen on the ongoing server to the
// originating server.

import net from 'node:net'
import url from 'node:url'

import * as net_utils from '@haraka/net-utils'

import smtp_client_mod from '../../smtp_client.js'
import tls_socket from '../../tls_socket.js'

export function register() {
    this.load_errs = []

    this.load_smtp_forward_ini()

    if (this.load_errs.length > 0) return

    if (this.cfg.main.check_sender) {
        this.register_hook('mail', 'check_sender')
    }

    if (this.cfg.main.check_recipient) {
        this.register_hook('rcpt', 'check_recipient')
    }

    this.register_hook('rcpt_ok', 'defer_split_route')
    this.register_hook('queue', 'queue_forward')
    this.register_hook('queue_ok', 'restore_rcpts', -100)

    if (this.cfg.main.enable_outbound) {
        // deliver local message via smtp forward when relaying=true
        this.register_hook('queue_outbound', 'queue_forward')
    }

    // may specify more specific [per-domain] outbound routes
    this.register_hook('route', 'route')
}

export function load_smtp_forward_ini() {
    this.cfg = this.config.get(
        'smtp_forward.ini',
        {
            booleans: [
                '-main.enable_tls',
                '-main.enable_outbound',
                'main.one_message_per_rcpt',
                '-main.check_sender',
                '-main.check_recipient',
                '*.enable_tls',
                '*.enable_outbound',
                '+tls.requestCert',
                '+tls.honorCipherOrder',
                '-tls.rejectUnauthorized',
            ],
        },
        () => {
            this.load_smtp_forward_ini()
        },
    )

    // Build backend TLS options from tls.ini [main] + this plugin's [tls] section.
    // Re-derived on every (re)load so SIGHUP picks up edits.
    this.tls_options = tls_socket.load_plugin_tls_options(this.cfg.tls || {})
}

export function route_for(key) {
    if (!key) return undefined

    return Object.hasOwn(this.cfg, key) ? this.cfg[key] : undefined
}

export function get_config(conn, rcpt = conn.transaction?.rcpt_to[0]) {
    if (!conn.transaction) return this.cfg.main

    let dom, address
    if (this.cfg.main.domain_selector === 'mail_from') {
        if (!conn.transaction.mail_from) return this.cfg.main
        dom = conn.transaction.mail_from.host
        address = conn.transaction.mail_from.address
    } else {
        if (!rcpt) return this.cfg.main
        dom = rcpt.host
    }

    const by_address = this.route_for(address)
    if (by_address) return by_address

    return this.route_for(dom) || this.cfg.main // no specific route
}

// A section without a destination uses [main]'s, along with the AUTH and TLS settings that go with it.
export function get_route(conn, rcpt) {
    const cfg = this.get_config(conn, rcpt)
    const route = cfg.host || cfg.forwarding_host_pool ? { ...cfg } : { ...this.cfg.main, ...cfg }
    if (route.host) route.port ||= this.cfg.main.port || 25
    return route
}

// Recipients may share a backend session only when all of these match.
function session_key(cfg) {
    return JSON.stringify([
        cfg.forwarding_host_pool || [cfg.host, cfg.port],
        cfg.auth_type,
        cfg.auth_user,
        cfg.auth_pass,
        tls_socket.get_tls_mode(cfg, 'none'),
    ])
}

// A recipient can expand to several targets, which are accepted or deferred together.
// The first is never deferred: it would be refused again on every retry.
export function defer_split_route(next, connection) {
    const txn = connection?.transaction
    // a mail client reports a deferral to its user as a failure; queue_forward splits instead
    if (!txn || connection.relaying) return next()

    const start = connection.rcpt_group?.start ?? txn.rcpt_to.length - 1
    if (start < 1) return next()

    const first_route = this.get_route(connection, txn.rcpt_to[0])
    if (!this.forward_enabled(connection, first_route)) return next()

    const first_key = session_key(first_route)
    if (txn.rcpt_to.slice(start).every((rcpt) => session_key(this.get_route(connection, rcpt)) === first_key)) {
        return next()
    }

    txn.results.add(this, { msg: 'rcpt_to.split' })
    next(DENYSOFT, 'Split transaction, retry soon')
}

export function is_outbound_enabled(dom_cfg) {
    if ('enable_outbound' in dom_cfg) return dom_cfg.enable_outbound // per-domain flag

    return this.cfg.main.enable_outbound // follow the global configuration
}

export function check_sender(next, connection, params) {
    const txn = connection?.transaction
    if (!txn) return

    const email = params[0].address
    if (!email) {
        txn.results.add(this, { skip: 'mail_from.null', emit: true })
        return next()
    }

    const domain = params[0].host.toLowerCase()
    if (!this.route_for(domain)) return next()

    // domain is defined in smtp_forward.ini
    txn.notes.local_sender = true

    if (!connection.relaying) {
        txn.results.add(this, { fail: 'mail_from!spoof' })
        return next(DENY, 'Spoofed MAIL FROM')
    }

    txn.results.add(this, { pass: 'mail_from' })
    next()
}

// Returns an smtp:// URL, or undefined when no host is configured. Throws on
// an invalid host or port.
export function get_next_hop(dom_cfg) {
    const host = dom_cfg.host || this.cfg.main.host
    if (!host) return undefined

    return `smtp://${net_utils.Endpoint.parse(host, dom_cfg.port || this.cfg.main.port || 25)}`
}

export function set_queue(connection, queue_wanted, domain) {
    const dom_cfg = this.route_for(domain) ?? {}

    if (!queue_wanted) queue_wanted = dom_cfg.queue || this.cfg.main.queue
    if (!queue_wanted) return true

    let dst_host
    try {
        dst_host = this.get_next_hop(dom_cfg)
    } catch {
        // check_recipient rejects an invalid smtp_forward host before calling here
    }

    const notes = connection?.transaction?.notes
    if (!notes) return false
    if (!notes.get('queue.wants')) {
        notes.set('queue.wants', queue_wanted)
        if (dst_host) notes.set('queue.next_hop', dst_host)
        return true
    }

    // multiple recipients with same destination
    if (notes.get('queue.wants') === queue_wanted) {
        if (!dst_host) return true

        const next_hop = notes.get('queue.next_hop')
        if (!next_hop) return true
        if (next_hop === dst_host) return true
    }

    // multiple recipients with different forward host, soft deny
    return false
}

// Outbound would send every domain to queue.next_hop. Without it, the route
// hook picks each domain's host.
function clear_next_hop(notes) {
    if (notes.get('queue.wants') === 'smtp_forward') delete notes.queue.next_hop
}

// queue_forward delivers these by route
export function can_span_routes(connection) {
    if (!connection.relaying && !connection.rcpt_group) return false

    const { notes } = connection.transaction
    if (notes.get('queue.wants') !== 'smtp_forward') return false

    clear_next_hop(notes)
    return true
}

export function check_recipient(next, connection, params) {
    const txn = connection?.transaction
    if (!txn) return

    const rcpt = params[0]
    if (!rcpt.host) {
        txn.results.add(this, { skip: 'rcpt!domain' })
        return next()
    }

    if (connection.relaying && txn.notes.local_sender) {
        this.set_queue(connection, 'outbound')
        txn.results.add(this, { pass: 'relaying local_sender' })
        return next(OK)
    }

    const domain = rcpt.host.toLowerCase()
    const dom_cfg = this.route_for(domain)
    if (dom_cfg !== undefined) {
        try {
            this.get_next_hop(dom_cfg)
        } catch (err) {
            connection.logerror(this, `invalid host for ${domain}: ${err.message}`)
            txn.results.add(this, { err: 'rcpt_to.invalid_host' })
            return next(DENYSOFT, 'Routing misconfigured, retry later')
        }
        if (this.set_queue(connection, 'smtp_forward', domain) || this.can_span_routes(connection)) {
            txn.results.add(this, { pass: 'rcpt_to' })
            return next(OK)
        }
        txn.results.add(this, { pass: 'rcpt_to.split' })
        return next(DENYSOFT, 'Split transaction, retry soon')
    }

    // the MAIL FROM domain is not local and neither is the RCPT TO
    // Another RCPT plugin may vouch for this recipient.
    txn.results.add(this, { msg: 'rcpt!local' })
    next()
}

export function auth(cfg, connection, smtp_client) {
    connection.loginfo(
        this,
        `Configuring authentication for SMTP server ${new net_utils.Endpoint({ host: cfg.host, port: cfg.port })}`,
    )
    smtp_client.on('capabilities', () => {
        connection.loginfo(this, 'capabilities received')

        // XCLIENT was just sent; the EHLO that follows it re-runs this with STARTTLS
        if (smtp_client.command === 'xclient') return
        // an earlier capabilities listener already deferred and released it
        if (smtp_client.is_destroyed()) return

        if ('secured' in smtp_client) {
            connection.loginfo(this, 'secured is pending')
            if (smtp_client.secured === false) {
                connection.loginfo(this, 'Waiting for STARTTLS to complete. AUTH postponed')
                return
            }
        }

        if (!smtp_client_mod.may_send_auth(smtp_client, cfg)) {
            connection.logerror(this, 'Not sending AUTH credentials over an unencrypted connection')
            return smtp_client.defer('backend AUTH requires TLS, which this session lacks')
        }

        function base64(str) {
            const buffer = Buffer.from(str, 'UTF-8')
            return buffer.toString('base64')
        }

        if (cfg.auth_type === 'plain') {
            connection.loginfo(this, `Authenticating with AUTH PLAIN ${cfg.auth_user}`)
            smtp_client.send_command('AUTH', `PLAIN ${base64(`\0${cfg.auth_user}\0${cfg.auth_pass}`)}`)
            return
        }

        if (cfg.auth_type === 'login') {
            smtp_client.authenticating = true
            smtp_client.authenticated = false

            connection.loginfo(this, `Authenticating with AUTH LOGIN ${cfg.auth_user}`)
            smtp_client.send_command('AUTH', 'LOGIN')
            smtp_client.on('auth', () => {
                // do nothing
            })
            smtp_client.on('auth_username', () => {
                smtp_client.send_command(base64(cfg.auth_user))
            })
            smtp_client.on('auth_password', () => {
                smtp_client.send_command(base64(cfg.auth_pass))
            })
        }
    })
}

export function forward_enabled(conn, dom_cfg) {
    const q_wants = conn.transaction.notes.get('queue.wants')
    if (q_wants && q_wants !== 'smtp_forward') {
        conn.logdebug(this, `skipping, unwanted (${q_wants})`)
        return false
    }

    if (conn.relaying && !this.is_outbound_enabled(dom_cfg)) {
        conn.logdebug(this, 'skipping, outbound disabled')
        return false
    }

    return true
}

export function queue_forward(next, connection) {
    if (connection.remote.closed) return
    const txn = connection.transaction

    const sessions = new Map()
    const not_forwarded = []
    for (const rcpt of txn.rcpt_to) {
        const cfg = this.get_route(connection, rcpt)
        if (!this.forward_enabled(connection, cfg)) {
            not_forwarded.push(rcpt)
            continue
        }
        const key = session_key(cfg)
        if (!sessions.has(key)) sessions.set(key, { cfg, rcpts: [] })
        sessions.get(key).rcpts.push(rcpt)
    }
    if (!sessions.size) return next()

    const pending = [...sessions.values()]
    if (pending.some(({ cfg }) => !cfg.host && !cfg.forwarding_host_pool)) {
        connection.logerror(this, 'no host or forwarding_host_pool configured')
        return next()
    }
    let delivered = false

    const forward_pending = () => {
        const { cfg, rcpts } = pending.shift()
        const done = (code, msg) => {
            if (code !== OK) {
                // declining would offer the delivered recipients to the next queue plugin
                if (delivered && !code) return next(DENYSOFT, 'Forwarding failed, retry later')
                return next(code, msg)
            }
            delivered = true
            if (pending.length) return forward_pending()
            if (!not_forwarded.length) return next(OK, msg)
            txn.notes.smtp_forward_rcpts = txn.rcpt_to
            txn.rcpt_to = not_forwarded
            clear_next_hop(txn.notes)
            next()
        }

        try {
            this.forward_session(done, connection, txn, cfg, rcpts)
        } catch (err) {
            // later sessions start in a socket handler, where a throw would crash the process
            connection.logerror(this, `forwarding failed: ${err.message}`)
            done()
        }
    }
    forward_pending()
}

// Outbound is done with its share, so the other queue_ok hooks get every recipient.
export function restore_rcpts(next, connection) {
    const txn = connection.transaction
    if (txn?.notes.smtp_forward_rcpts) txn.rcpt_to = txn.notes.smtp_forward_rcpts
    next()
}

// Each check costs a RSET, and a server may end a session over too many without a delivery:
// Exim after 10 (smtp_accept_max_nonmail), Postfix after 100 (smtpd_junk_command_limit).
// The copies for more recipients go out unchecked.
const MAX_CHECKED_RCPTS = 8
// a slow backend must have time left to take the copies before the queue hook times out
const MAX_CHECK_MS = 5000

export function forward_session(next, connection, txn, cfg, rcpts) {
    const plugin = this

    smtp_client_mod.get_client_plugin(plugin, connection, cfg, (err, smtp_client) => {
        smtp_client.next = next

        let rcpt = 0
        // The client gets one answer for the whole message, so ask about every recipient before
        // sending any copy. One per MAIL, as the backend may take no more than that.
        let checking = cfg.one_message_per_rcpt && rcpts.length > 1 && rcpts.length <= MAX_CHECKED_RCPTS
        const started = Date.now()

        if (cfg.auth_user) plugin.auth(cfg, connection, smtp_client)

        connection.loginfo(
            plugin,
            `forwarding to ${cfg.forwarding_host_pool ? 'host_pool' : new net_utils.Endpoint({ host: cfg.host, port: cfg.port })}`,
        )

        function get_rs() {
            return txn?.results ?? connection.results
        }

        function dead_sender() {
            if (smtp_client.is_dead_sender(plugin, connection)) {
                get_rs().add(plugin, { err: 'dead sender' })
                return true
            }
            // the queue hook timed out, and the client has since begun another message
            if (connection.transaction !== txn) {
                get_rs().add(plugin, { err: 'transaction ended' })
                smtp_client.release()
                return true
            }
            return false
        }

        function send_rcpt() {
            if (dead_sender() || !txn) return
            if (rcpt === rcpts.length) {
                smtp_client.send_command('DATA')
                return
            }
            smtp_client.send_command('RCPT', `TO:${rcpts[rcpt].format(!smtp_client.smtputf8)}`)
            rcpt++
        }

        smtp_client.on('mail', send_rcpt)

        if (cfg.one_message_per_rcpt) {
            smtp_client.on('rcpt', () => {
                if (dead_sender()) return
                smtp_client.send_command(checking ? 'RSET' : 'DATA')
            })
        } else {
            smtp_client.on('rcpt', send_rcpt)
        }

        smtp_client.on('data', () => {
            if (dead_sender()) return
            smtp_client.start_data(txn.message_stream)
        })

        smtp_client.on('dot', () => {
            if (dead_sender() || !txn) return

            get_rs().add(plugin, { pass: smtp_client.response })
            if (rcpt < rcpts.length) {
                smtp_client.send_command('RSET')
                return
            }
            smtp_client.call_next(OK, smtp_client.response)
            smtp_client.release()
        })

        smtp_client.on('rset', () => {
            if (dead_sender() || !txn) return
            if (checking && (rcpt === rcpts.length || Date.now() - started > MAX_CHECK_MS)) {
                checking = false
                rcpt = 0
            }
            smtp_client.send_command('MAIL', `FROM:${txn.mail_from.format(!smtp_client.smtputf8)}`)
        })

        smtp_client.on('bad_code', (code, msg) => {
            if (dead_sender() || !txn) return
            smtp_client.call_next(code && code[0] === '5' ? DENY : DENYSOFT, msg)
            smtp_client.release()
        })
    })
}

export const get_mx_next_hop = (next_hop) => {
    // queue.wants && queue.next_hop are mechanisms for fine-grained MX routing.
    // Plugins can specify a queue to perform the delivery as well as a route. A
    // plugin that uses this is qmail-deliverable, which can direct email delivery
    // via smtp_forward, outbound (SMTP), and outbound (LMTP).
    const dest = new url.URL(next_hop)
    const using_lmtp = dest.protocol === 'lmtp:'
    // dest.hostname keeps the brackets on IPv6 literals; Endpoint strips them
    const ep = net_utils.Endpoint.parse(dest.host, using_lmtp ? 24 : 25)
    const mx = {
        priority: 0,
        port: ep.port,
        exchange: ep.host,
    }
    if (using_lmtp) mx.using_lmtp = true
    if (dest.username) {
        mx.auth_type = 'plain'
        mx.auth_user = dest.username
        mx.auth_pass = dest.password
    }
    return mx
}

export function route(next, hmail, route) {
    this.find_mx(
        (rc, mx) => {
            if (rc !== OK) return next()
            next(OK, { relay: mx })
        },
        hmail,
        route.domain,
    )
}

// The mode that queue_forward uses with `host`, after the plugin's [tls] section. Outbound doesn't apply that section.
function get_plugin_tls_mode(plugin, host, tls) {
    const { force_tls_hosts = [], no_tls_hosts = [], rejectUnauthorized } = plugin.tls_options ?? {}
    // queue_forward also matches the address it connects to. For a host name it isn't known here, so any could match.
    const may_match = !net.isIP(host) && force_tls_hosts.some((item) => net.isIP(String(item).split('/')[0]))
    if (may_match || net_utils.ip_in_list(force_tls_hosts, host)) return 'verified'
    if (net_utils.ip_in_list(no_tls_hosts, host)) return 'none'
    return rejectUnauthorized && tls !== 'none' ? 'verified' : tls
}

// Adds the login and TLS mode that go with the destination of a domain section, when `mx` lacks them.
// Outbound holds a login back until the session is encrypted, unless the mode is `none`. So the login needs a mode
// that says which: with any other, mail to a host without STARTTLS would wait for it and bounce.
// It also needs the mode that queue_forward would use, or a login for a verified host could go to an impostor.
export function add_route_login(mx, cfg) {
    if (cfg.forwarding_host_pool) return // outbound doesn't use the pool

    const route = cfg.host ? cfg : { ...this.cfg.main, ...cfg }
    // enable_tls is always set in [main], so only `tls` tells what the operator chose
    const tls = mx.tls ?? tls_socket.get_tls_mode({ tls: route.tls })
    const is_plaintext = tls === 'none' && String(route.tls).toLowerCase() === 'none'
    const is_mandatory = tls_socket.is_tls_mandatory(tls)
    const plugin_tls = get_plugin_tls_mode(this, mx.exchange, tls)
    if (is_mandatory && plugin_tls !== 'none') mx.tls = tls

    if (plugin_tls !== tls || !(is_plaintext || is_mandatory)) {
        if (route.auth_user && route.auth_pass && !(mx.auth_user && mx.auth_pass)) {
            const modes = plugin_tls === tls ? 'required, verified or none' : plugin_tls
            this.logwarn(`outbound to ${mx.exchange} won't use the login, set tls to ${modes}`)
        }
        return
    }

    mx.tls = tls
    for (const o of ['auth_type', 'auth_user', 'auth_pass']) {
        if (route[o] !== undefined) mx[o] = route[o]
    }
}

// queue.next_hop can come from another plugin
function is_own_next_hop(plugin, cfg, next_hop) {
    try {
        return plugin.get_next_hop(cfg) === next_hop
    } catch {
        return false // an invalid host
    }
}

export function find_mx(next, hmail, domain) {
    const qw = hmail.todo.notes.get('queue.wants')
    if (qw && !['smtp_forward', 'outbound'].includes(qw)) return next()

    const dom =
        this.cfg.main.domain_selector === 'mail_from' ? hmail.todo.mail_from.host.toLowerCase() : domain.toLowerCase()
    const cfg = this.route_for(dom)
    const tls = cfg && tls_socket.get_tls_mode(cfg)

    const next_hop = hmail.todo.notes.get('queue.next_hop')
    if (qw === 'smtp_forward' && next_hop) {
        const mx = this.get_mx_next_hop(next_hop)
        if (tls) mx.tls = tls
        if (cfg && is_own_next_hop(this, cfg, next_hop)) this.add_route_login(mx, cfg)
        return next(OK, mx)
    }

    if (cfg === undefined) {
        this.logdebug(`using DNS MX for: ${domain}`)
        return next()
    }

    const mx_opts = ['auth_type', 'auth_user', 'auth_pass', 'bind', 'bind_helo', 'using_lmtp']

    const mx = {
        priority: 0,
        exchange: cfg.host || this.cfg.main.host,
        port: cfg.port || this.cfg.main.port || 25,
    }

    // apply auth/mx options
    for (const o of mx_opts) {
        if (cfg[o] === undefined) continue
        mx[o] = cfg[o]
    }

    if (tls) mx.tls = tls
    this.add_route_login(mx, cfg)

    next(OK, mx)
}
