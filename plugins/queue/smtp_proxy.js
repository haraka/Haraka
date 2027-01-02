// Proxy to an SMTP server
// Opens the connection to the ongoing SMTP server at MAIL FROM time
// and passes back any errors seen on the ongoing server to the
// originating server.

import * as net_utils from '@haraka/net-utils'

import smtp_client_mod from '../../smtp_client.js'
import tls_socket from '../../tls_socket.js'

export function register() {
    this.load_smtp_proxy_ini()

    if (this.cfg.main.enable_outbound) {
        this.register_hook('queue_outbound', 'hook_queue')
    }
}

export function load_smtp_proxy_ini() {
    this.cfg = this.config.get(
        'smtp_proxy.ini',
        {
            booleans: [
                '-main.enable_tls',
                '+main.enable_outbound',
                '+tls.requestCert',
                '+tls.honorCipherOrder',
                '-tls.rejectUnauthorized',
            ],
        },
        () => {
            this.load_smtp_proxy_ini()
        },
    )

    // Build backend TLS options from tls.ini [main] + this plugin's [tls] section.
    // Re-derived on every (re)load so SIGHUP picks up edits.
    this.tls_options = tls_socket.load_plugin_tls_options(this.cfg.tls || {})

    if (this.cfg.main.enable_outbound) {
        this.lognotice('outbound enabled, will default to disabled in Haraka v3 (see #1472)')
    }
}

// outbound delivers this message, so the backend has no say in its recipients
export function is_for_outbound(connection) {
    return Boolean(connection.relaying && !this.cfg.main.enable_outbound)
}

export function hook_mail(next, connection, params) {
    const c = this.cfg.main
    if (this.is_for_outbound(connection)) return next()

    connection.loginfo(
        this,
        `forwarding to ${c.forwarding_host_pool ? 'configured forwarding_host_pool' : new net_utils.Endpoint({ host: c.host, port: c.port })}`,
    )
    smtp_client_mod.get_client_plugin(this, connection, c, (err, smtp_client) => {
        connection.notes.smtp_client = smtp_client
        smtp_client.next = next
        // the recipients aren't known yet
        smtp_client.declare_smtputf8 = 'SMTPUTF8' in (params?.[1] ?? {})

        smtp_client.on('mail', smtp_client.call_next)
        smtp_client.on('rcpt', smtp_client.call_next)
        smtp_client.on('data', smtp_client.call_next)

        smtp_client.on('dot', () => {
            if (smtp_client.is_dead_sender(this, connection)) {
                delete connection.notes.smtp_client
                return
            }

            smtp_client.call_next(OK, smtp_client.response)
            smtp_client.release()
            delete connection.notes.smtp_client
        })

        // prepend: get_client_plugin's listeners call next(), and the
        // following hook must not find the dead client
        const forget_client = () => delete connection.notes.smtp_client
        smtp_client.prependListener('error', forget_client)
        smtp_client.prependListener('connection-error', forget_client)

        smtp_client.on('bad_code', (code) => {
            smtp_client.call_next(code.match(/^4/) ? DENYSOFT : DENY, smtp_client.response.slice())

            if (smtp_client.command !== 'rcpt') {
                // errors are OK for rcpt, but nothing else
                // this can also happen if the destination server
                // times out, but that is okay.
                connection.loginfo(this, 'message denied, proxying failed')
                smtp_client.release()
                delete connection.notes.smtp_client
            }
        })
    })
}

export function hook_rcpt_ok(next, connection, recipient) {
    const { smtp_client } = connection.notes
    if (!smtp_client) return next()
    // a rcpt plugin can turn relaying on after hook_mail
    if (this.is_for_outbound(connection)) return hook_rset(next, connection)
    if (smtp_client.is_dead_sender(this, connection)) {
        delete connection.notes.smtp_client
        return
    }
    smtp_client.next = next
    smtp_client.send_command('RCPT', `TO:${recipient.format(!smtp_client.smtputf8)}`)
}

export function hook_data(next, connection) {
    const { smtp_client } = connection.notes
    if (!smtp_client) return next()

    if (smtp_client.is_dead_sender(this, connection)) {
        delete connection.notes.smtp_client
        return
    }
    smtp_client.next = next
    smtp_client.send_command('DATA')
}

export function hook_queue(next, connection) {
    if (!connection?.transaction || !connection?.notes) return next()

    const { smtp_client } = connection.notes
    if (!smtp_client) return next()

    if (smtp_client.is_dead_sender(this, connection)) {
        delete connection.notes.smtp_client
        return
    }
    smtp_client.next = next
    smtp_client.start_data(connection.transaction.message_stream)
}

export const hook_rset = (next, connection) => {
    const { smtp_client } = connection.notes
    if (!smtp_client) return next()
    smtp_client.release()
    delete connection.notes.smtp_client
    next()
}

// EHLO, HELO, STARTTLS, AUTH and every rejection reset the
// transaction without an RSET. Release the backend client then too, or each
// MAIL leaves one open until its idle timeout.
export { hook_rset as hook_reset_transaction }

export { hook_rset as hook_quit }

export const hook_disconnect = (next, connection) => {
    const { smtp_client } = connection.notes
    if (!smtp_client) return next()
    smtp_client.release()
    delete connection.notes.smtp_client
    smtp_client.call_next()
    next()
}
