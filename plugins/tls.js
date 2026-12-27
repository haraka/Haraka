// TLS is built into Haraka. This plugin conditionally advertises STARTTLS.
// see 'haraka -h tls' for help

/* global server */

import * as net_utils from '@haraka/net-utils'

import tls_socket from '../tls_socket.js'

// exported so tests can override config dir
export { net_utils }

export function register() {
    tls_socket.load_tls_ini()

    if (tls_socket.cfg.redis.disable_for_failed_hosts) this.logdebug('Will disable STARTTLS for failing TLS hosts')

    this.register_hook('capabilities', 'advertise_starttls')
    this.register_hook('unrecognized_command', 'upgrade_connection')
}

export function advertise_starttls(next, connection) {
    // if no TLS setup incomplete/invalid, don't advertise
    if (!tls_socket.tls_valid) {
        this.logerror('no valid TLS config')
        return next()
    }

    /* Caution: do not advertise STARTTLS if already TLS upgraded */
    if (connection.tls.enabled) return next()

    if (this.net_utils.ip_in_list(tls_socket.cfg.no_tls_hosts, connection.remote.ip)) {
        return next()
    }

    function enable_tls() {
        connection.capabilities.push('STARTTLS')
        connection.tls.advertised = true
        next()
    }

    // check if local port is excluded from starttls advertisement
    if (tls_socket.cfg.main.no_starttls_ports.includes(connection.local.port)) return next()

    // exclude port 587 from NO-GO
    if (connection.local.port === 587) return enable_tls()

    if (!tls_socket.cfg.redis || !server.notes.redis) {
        return enable_tls()
    }

    const { redis } = server.notes
    const dbkey = `no_tls_in|${connection.remote.ip}`

    redis
        .get(dbkey)
        .then((dbr) => {
            if (!dbr) return enable_tls()
            connection.results.add(this, { msg: 'no_tls' })
            next(CONT, 'STARTTLS disabled because previous attempt failed')
        })
        .catch((err) => {
            connection.results.add(this, { err })
            enable_tls()
        })
}

export function set_notls(connection) {
    if (!tls_socket.cfg.redis.disable_for_failed_hosts) return
    if (!server.notes.redis) return

    const expiry = tls_socket.cfg.redis.disable_inbound_expiry || 3600

    this.lognotice(connection, `STARTTLS failed. Marking ${connection.remote.ip} as non-TLS host for ${expiry} seconds`)

    server.notes.redis.setEx(`no_tls_in|${connection.remote.ip}`, expiry, new Date().toISOString())
}

export function upgrade_connection(next, connection, params) {
    if (params[0].toUpperCase() !== 'STARTTLS') return next()

    // RFC 3207 §4: STARTTLS takes no parameters
    if (params[1]) {
        return connection.respond(501, 'Syntax error (STARTTLS takes no parameters)', () => next(OK))
    }

    // RFC 3207 §4.2: a client must not STARTTLS within TLS
    if (connection.tls.enabled) {
        return connection.respond(503, '5.5.1 TLS already active', () => next(OK))
    }

    if (!connection.tls.advertised) return next()

    // RFC 3207 §4.2: TLS must not inherit a login from the plaintext leg
    if (connection.notes.auth_user) {
        return connection.respond(503, '5.5.1 STARTTLS not permitted after AUTH', () => next(OK))
    }

    // RFC 3207 §4: discard any plaintext the client pipelined after
    // STARTTLS. Otherwise connection.respond() restores state to CMD and
    // re-enters _process_data(), parsing and executing those buffered
    // cleartext commands before the TLS handshake completes (STARTTLS
    // command injection). Mirrors the buffer-nuke already used for
    // SSL-over-plaintext detection in connection.process_line().
    connection.current_data = null

    /* Respond to STARTTLS command. */
    connection.respond(220, 'Go ahead.')

    const plugin = this
    let called_next = false
    // adjust plugin.timeout like so: echo '45' > config/tls.timeout
    const timeout = plugin.timeout - 1

    function nextOnce(disconnected) {
        if (called_next) return
        called_next = true
        clearTimeout(connection.notes.tls_timer)
        if (!disconnected) connection.lognotice(plugin, 'timeout setting up TLS')
        plugin.set_notls(connection)
        return next(DENYSOFTDISCONNECT)
    }

    if (timeout && timeout > 0) {
        connection.notes.tls_timer = setTimeout(nextOnce, timeout * 1000)
    }

    connection.notes.cleanUpDisconnect = nextOnce

    /* Upgrade the connection to TLS. */
    connection.client.upgrade((verified, verifyError, cert, cipher) => {
        if (called_next) return
        clearTimeout(connection.notes.tls_timer)
        called_next = true
        connection.reset_transaction(() => {
            connection.setTLS({
                cipher,
                verified,
                verifyError,
                peerCertificate: cert,
            })

            connection.results.add(plugin, connection.tls)
            plugin.emit_upgrade_msg(connection, verified, verifyError, cert, cipher)
            next(OK)
        })
    })
}

export const hook_disconnect = (next, connection) => {
    if (connection.notes.cleanUpDisconnect) {
        connection.notes.cleanUpDisconnect(true)
    }
    next()
}

export function emit_upgrade_msg(conn, verified, verifyError, cert, cipher) {
    let msg = 'secured:'
    if (cipher) {
        msg += ` cipher=${cipher.name} version=${cipher.version}`
    }
    msg += ` verified=${verified}`
    if (verifyError) msg += ` error="${verifyError}"`
    if (cert) {
        if (cert.subject) {
            msg += ` cn="${cert.subject.CN}" organization="${cert.subject.O}"`
        }
        if (cert.issuer) msg += ` issuer="${cert.issuer.O}"`
        if (cert.valid_to) msg += ` expires="${cert.valid_to}"`
        if (cert.fingerprint) msg += ` fingerprint=${cert.fingerprint}`
    }

    conn.loginfo(this, msg)
    return msg
}
