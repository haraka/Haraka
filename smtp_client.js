// SMTP client object and class. This allows every part of the client
// protocol to be hooked for different levels of control, such as
// smtp_forward and smtp_proxy queue plugins.
// It can use HostPool to get a connection to a pool of
// possible hosts in the configuration value "forwarding_host_pool", rather
// than a bunch of connections to a single host from the configuration values
// in "host" and "port" (see host_pool.js).

import events from 'node:events'
import net from 'node:net'

import * as constants from '@haraka/constants'
import * as net_utils from '@haraka/net-utils'
import * as utils from '@haraka/utils'

import tls_socket from './tls_socket.js'
import logger from './logger.js'
import { is_accepted, OversizedReply, ReplyReader } from './smtp_reply.js'

const client_lib = {}
const HostPool = net_utils.HostPool

const LOGIN_PROMPTS = new Map([
    ['VXNlcm5hbWU6', 'auth_username'], // Username:
    ['dXNlcm5hbWU6', 'auth_username'], // username: (smtp.163.com)
    ['UGFzc3dvcmQ6', 'auth_password'], // Password:
])

const STATE = {
    IDLE: 1,
    DESTROYED: 4,
}

class SMTPClient extends events.EventEmitter {
    constructor(opts = {}) {
        super()
        this.uuid = utils.uuid()
        this.connect_timeout = parseInt(opts.connect_timeout) || 30
        this.socket = opts.socket || this.get_socket(opts)
        this.socket.setTimeout(this.connect_timeout * 1000)
        this.socket.setKeepAlive(true)
        this.state = STATE.IDLE
        this.command = 'greeting'
        this.reader = new ReplyReader()
        this.response = []
        this.sending_message = false
        this.connected = false
        this.authenticating = false
        this.authenticated = false
        this.login_prompts = new Set()
        this.auth_capabilities = []
        this.host = opts.host
        this.port = opts.port
        this.smtputf8 = false

        const client = this

        client.socket.on('line', (line) => {
            // release() drops the listeners but a buffered reply can still arrive
            if (client.state === STATE.DESTROYED) return
            client.emit('server_protocol', line)
            let reply
            try {
                reply = client.reader.read(line)
            } catch (err) {
                client.fail(
                    err instanceof OversizedReply
                        ? `${client.uuid}: Oversized reply from upstream server to ${client.loggable_command()}`
                        : `${client.uuid}: Unrecognized response from upstream server: ${line}`,
                )
                return
            }
            if (!reply || client.is_stray(reply)) return

            const { code } = reply
            const msg = reply.lines.at(-1)
            client.response = reply.lines

            if (client.command === 'auth' || client.authenticating) {
                // not client.command: during AUTH LOGIN it holds the base64 username or password
                logger.info(
                    `SERVER RESPONSE, CLIENT AUTH, authenticating=${client.authenticating},code=${code},msg=${msg}`,
                )
                if (/^3/.test(code)) {
                    const prompt = client.next_login_prompt(msg)
                    if (prompt) {
                        client.login_prompts.add(prompt)
                        client.emit(prompt)
                        return
                    }
                    if (client.is_login()) {
                        client.defer(`Unexpected reply to AUTH: ${code} ${msg}`)
                        return
                    }
                }
                if (/^2/.test(code) && client.authenticating) {
                    logger.info('AUTHENTICATED')
                    client.authenticating = false
                    client.authenticated = true
                    client.emit('auth')
                    return
                }
            }

            // taking it for the verdict on the message would lose the message
            if (client.sending_message && !/^[45]/.test(code)) {
                client.defer(`Unexpected reply before the end of the message: ${code} ${client.response.join(' ')}`)
                return
            }

            // a caller running its own SASL exchange answers this from its 'auth' listener
            const is_challenge = client.command === 'auth' && code[0] === '3'

            if (!is_accepted(client.command, code) && !/^[45]/.test(code) && !is_challenge) {
                client.defer(`Unexpected reply to ${client.loggable_command()}: ${code} ${client.response.join(' ')}`)
                return
            }

            if (client.command === 'ehlo') {
                if (code.match(/^5/)) {
                    // Handle fallback to HELO if EHLO is rejected
                    client.emit('greeting', 'HELO')
                    return
                }
                // a refused EHLO lists no extensions: its text is for bad_code
                if (code[0] === '2') {
                    client.emit('capabilities')
                    if (client.command !== 'ehlo') return
                }
            }

            // RFC 3207's refusal is 454; some servers send 5xx. A 421 closes
            // the session (RFC 5321 §3.8), so it goes to bad_code like any other.
            if (client.command === 'starttls' && /^[45]/.test(code) && code !== '421') {
                if (tls_socket.is_tls_mandatory(client.tls_mode)) {
                    // a TLS failure is transient, never a reason to reject the message
                    client.defer(`STARTTLS refused: ${code} ${client.response.join(' ')}`)
                    return
                }
                client.emit('helo')
                return
            }

            if (client.command === 'xclient' && /^5/.test(code)) {
                // carry on without XCLIENT, but EHLO again: going straight to
                // MAIL would skip STARTTLS
                client.xclient_rejected = true
                client.emit('greeting', 'EHLO')
                return
            }

            if (/^[45]/.test(code)) {
                client.emit('bad_code', code, client.response.join(' '))
                return
            }

            switch (client.command) {
                case 'xclient':
                    client.xclient = true
                    client.emit('xclient', 'EHLO')
                    break
                case 'starttls':
                    client.upgrade(client.tls_options)
                    break
                case 'greeting':
                    client.connected = true
                    client.emit('greeting', 'EHLO')
                    break
                case 'ehlo':
                    client.emit('helo')
                    break
                case 'helo':
                case 'mail':
                case 'rcpt':
                case 'data':
                case 'dot':
                case 'rset':
                case 'auth':
                    client.emit(client.command)
                    break
                case 'quit':
                    client.emit('quit')
                    client.destroy()
                    break
                default:
                    client.fail(`${client.uuid}: Unexpected reply to ${client.loggable_command()}: ${line}`)
            }
        })

        client.socket.on('connect', () => {
            // Replace connection timeout with idle timeout
            client.socket.setTimeout((opts.idle_timeout || 300) * 1000)
            if (!client.socket.remoteAddress) {
                // "Value may be undefined if the socket is destroyed"
                logger.debug('socket.remoteAddress undefined')
                return
            }
            client.remote_ip = net_utils.normalize_ip(client.socket.remoteAddress)
        })

        function closed(msg) {
            return (error) => {
                if (!error) error = ''

                // error is e.g. "Error: connect ECONNREFUSED"
                const errMsg = `${client.uuid}: ${new net_utils.Endpoint({ host: client.host, port: client.port })} SMTP connection ${msg} ${error}`

                // A socket dying before we destroy() it is a backend failure:
                // whatever hook is waiting on call_next must hear about it.
                if (client.state !== STATE.DESTROYED) {
                    client.destroy()
                    client.emit('connection-error', errMsg)
                } else if (msg === 'errored' || msg === 'timed out') {
                    client.emit('connection-error', errMsg)
                }

                logger.debug(`[smtp_client] ${errMsg} (state=${client.state})`)
            }
        }

        client.socket.on('error', closed('errored'))
        client.socket.on('timeout', closed('timed out'))
        client.socket.on('close', closed('closed'))
        client.socket.on('end', closed('ended'))
    }

    // Taking it for the answer to the command just sent would put every later reply on the wrong
    // command. A server can hang up, or refuse a message, without waiting to be asked.
    is_stray({ code, unasked }) {
        if (!unasked || code === '421' || (this.command === 'dot' && /^[45]/.test(code))) return false
        // both prompts of AUTH LOGIN can come at once
        if (this.is_login() && code[0] === '3') return false
        logger.info(`[smtp_client] ${this.uuid}: ignoring a ${code} reply to no command`)
        return true
    }

    // callers of other SASL mechanisms listen for 'auth' instead
    is_login() {
        return this.authenticating && this.listenerCount('auth_username') > 0
    }

    // AUTH LOGIN has no standard, so servers word the prompts differently: other texts go by
    // their order. Each is answered once, or a server could ask for the password forever.
    next_login_prompt(msg) {
        const prompt =
            LOGIN_PROMPTS.get(msg) ??
            (this.is_login() && (this.login_prompts.has('auth_username') ? 'auth_password' : 'auth_username'))
        return this.login_prompts.has(prompt) ? undefined : prompt
    }

    // during AUTH LOGIN, command holds the base64 username or password
    loggable_command() {
        return this.authenticating ? 'AUTH' : this.command
    }

    // emit('error') with no listener throws, and a throw from the socket's
    // line handler kills the worker
    fail(msg) {
        if (this.listenerCount('error')) this.emit('error', msg)
        else logger.error(`[smtp_client] ${msg}`)
        this.destroy()
    }

    is_destroyed() {
        return this.state === STATE.DESTROYED
    }

    // A local policy refusal. Plugins answer a 4xx bad_code with DENYSOFT and release().
    defer(msg) {
        if (this.is_destroyed()) return
        this.response = [msg]
        this.emit('bad_code', '421', msg)
    }

    load_tls_options(opts = {}) {
        // RFC 6066 §3: a server name is never an IP address, and Node 26 throws on one.
        // The certificate is checked against host then.
        const peer = net.isIP(this.host) ? { host: this.host } : { servername: this.host }
        this.tls_options = { ...peer, ...opts }
    }

    send_command(command, data) {
        const line = command === 'dot' ? '.' : command + (data ? ` ${data}` : '')
        this.emit('client_protocol', line)
        this.command = command.toLowerCase()
        this.response = []
        this.reader.sent()
        this.socket.write(`${line}\r\n`)
    }

    start_data(data) {
        this.response = []
        this.command = 'dot'
        this.reader.sent()
        this.sending_message = true
        this.socket.once('unpipe', () => (this.sending_message = false))
        data.pipe(this.socket, {
            dot_stuffed: false,
            ending_dot: true,
            end: false,
        })
    }

    release() {
        if (this.state === STATE.DESTROYED) return
        const listeners = [
            'auth',
            'bad_code',
            'capabilities',
            'client_protocol',
            'connection-error',
            'data',
            'dot',
            'error',
            'greeting',
            'helo',
            'mail',
            'rcpt',
            'rset',
            'server_protocol',
            'xclient',
        ]
        logger.debug(`[smtp_client] ${this.uuid} releasing, state=${this.state}`)
        for (const l of listeners) {
            this.removeAllListeners(l)
        }

        if (this.connected) this.send_command('QUIT')
        this.destroy()
    }

    destroy() {
        if (this.state === STATE.DESTROYED) return
        this.state = STATE.DESTROYED
        this.socket.destroy()
    }

    upgrade(tls_options) {
        this.socket.upgrade(tls_options, (verified, verifyError, cert, cipher) => {
            logger.info(
                `secured:${
                    cipher ? ` cipher=${cipher.name} version=${cipher.version}` : ''
                } verified=${verified}${verifyError ? ` error="${verifyError}"` : ''}${
                    cert?.subject ? ` cn="${cert.subject.CN}" organization="${cert.subject.O}"` : ''
                }${cert?.issuer ? ` issuer="${cert.issuer.O}"` : ''}${
                    cert?.valid_to ? ` expires="${cert.valid_to}"` : ''
                }${cert?.fingerprint ? ` fingerprint=${cert.fingerprint}` : ''}`,
            )
        })
    }

    is_dead_sender(plugin, connection) {
        if (connection?.transaction) return false

        // This likely means the sender went away on us, cleanup.
        connection.logwarn(plugin, 'transaction went away, releasing smtp_client')
        this.release()
        return true
    }

    get_socket(opts) {
        const socket = tls_socket.connect({
            host: opts.host,
            port: opts.port,
            timeout: this.connect_timeout,
        })
        net_utils.add_line_processor(socket)
        return socket
    }
}

client_lib.smtp_client = SMTPClient

// Get a smtp_client for the given attributes.
// used only in testing
client_lib.get_client = (server, callback, opts = {}) => {
    const smtp_client = new SMTPClient(opts)
    logger.debug(`[smtp_client] uuid=${smtp_client.uuid} host=${opts.host} port=${opts.port} created`)
    callback(smtp_client)
}

client_lib.get_tls_mode = (smtp_client, config) => {
    const { no_tls_hosts = [], force_tls_hosts = [] } = smtp_client.tls_options ?? {}
    // smtp_client.host, not config.host: forwarding_host_pool picks the backend
    const names = [smtp_client.host, smtp_client.remote_ip].filter(Boolean)
    const listed = (list) => names.some((name) => net_utils.ip_in_list(list, name))

    let mode = tls_socket.get_tls_mode(config, 'none')
    if (listed(no_tls_hosts)) mode = 'none'
    if (listed(force_tls_hosts)) mode = tls_socket.stricter_tls_mode(mode, 'verified')
    return mode
}

client_lib.onCapabilitiesOutbound = (smtp_client, secured, connection, config, on_secured) => {
    const tls_mode = client_lib.get_tls_mode(smtp_client, config)

    // RFC 5321 §2.4: EHLO keywords are case-insensitive. A missed `starttls`
    // would leave AUTH to go out in cleartext.
    for (const line in smtp_client.response) {
        if (/^XCLIENT(?:\s|$)/i.test(smtp_client.response[line])) {
            if (!smtp_client.xclient && !smtp_client.xclient_rejected) {
                const { ip } = connection.remote
                smtp_client.send_command('XCLIENT', `ADDR=${net.isIPv6(ip) ? 'IPV6:' : ''}${ip}`)
                return
            }
        }

        if (/^SMTPUTF8(?:\s|$)/i.test(smtp_client.response[line])) {
            smtp_client.smtputf8 = true
        }

        if (/^STARTTLS(?:\s|$)/i.test(smtp_client.response[line]) && !secured && tls_mode !== 'none') {
            if (tls_mode === 'verified') smtp_client.tls_options.rejectUnauthorized = true
            smtp_client.tls_mode = tls_mode
            smtp_client.socket.on('secure', on_secured)
            smtp_client.secured = false // have to wait in forward plugin before we can do auth, even if capabilities are there on first EHLO
            smtp_client.send_command('STARTTLS')
            return
        }

        let auth_matches = smtp_client.response[line].match(/^AUTH (.*)$/i)
        if (auth_matches) {
            smtp_client.auth_capabilities = []
            auth_matches = auth_matches[1].split(' ')
            for (const authMatch of auth_matches) {
                smtp_client.auth_capabilities.push(authMatch.toLowerCase())
            }
        }
    }

    if (!secured && tls_socket.is_tls_mandatory(tls_mode)) {
        smtp_client.defer(`backend did not offer STARTTLS, required by tls=${tls_mode}`)
    }
}

// the parameters of MAIL, after EHLO has set smtputf8
client_lib.get_reverse_path = (smtp_client, { mail_from, rcpt_to = [] }) => {
    const { smtputf8, declare_smtputf8 } = smtp_client
    // RFC 6531 §3.4: a non-ASCII address in MAIL or RCPT needs the parameter
    const needs_smtputf8 =
        smtputf8 && (declare_smtputf8 || [mail_from, ...rcpt_to].some((addr) => /\P{ASCII}/u.test(addr.format(false))))
    return `FROM:${mail_from.format(!smtputf8)}${needs_smtputf8 ? ' SMTPUTF8' : ''}`
}

client_lib.may_send_auth = (smtp_client, config) =>
    smtp_client.secured === true || client_lib.get_tls_mode(smtp_client, config) === 'none'

// Get a smtp_client for the given attributes and set up the common
// config and listeners for plugins. This is what smtp_proxy and
// smtp_forward have in common.
client_lib.get_client_plugin = (plugin, connection, c, callback) => {
    // c = config
    // Merge in authentication settings from smtp_forward/proxy.ini if present
    // FIXME: config.auth could be changed when API isn't frozen
    if (c.auth_type || c.auth_user || c.auth_pass) {
        c.auth = {
            type: c.auth_type,
            user: c.auth_user,
            pass: c.auth_pass,
        }
    }

    const hostport = get_hostport(connection, c)
    const smtp_client = new SMTPClient({ ...hostport, connect_timeout: c.connect_timeout })
    logger.info(`[smtp_client] uuid=${smtp_client.uuid} host=${hostport.host} port=${hostport.port} created`)

    connection.logdebug(plugin, `Got smtp_client: ${smtp_client.uuid}`)

    let secured = false

    smtp_client.load_tls_options(plugin.tls_options)

    smtp_client.call_next = function (retval, msg) {
        if (this.next) {
            const { next } = this
            delete this.next
            next(retval, msg)
        }
    }

    smtp_client.on('client_protocol', (line) => {
        // Don't leak SASL credentials (AUTH PLAIN <base64>, or the bare
        // AUTH LOGIN username and password lines) into protocol logs.
        const safe =
            smtp_client.authenticating && !/^AUTH\s/i.test(line)
                ? '[redacted]'
                : String(line).replace(/^(AUTH\s+\S+\s+).+$/i, '$1[redacted]')
        connection.logprotocol(plugin, `C: ${safe}`)
    })

    smtp_client.on('server_protocol', (line) => {
        connection.logprotocol(plugin, `S: ${line}`)
    })

    function helo(command) {
        if (smtp_client.xclient) {
            smtp_client.send_command(command, connection.hello.host)
        } else {
            smtp_client.send_command(command, connection.local.host)
        }
    }
    smtp_client.on('greeting', helo)
    smtp_client.on('xclient', helo)

    function on_secured() {
        if (secured) return
        secured = true
        smtp_client.secured = true
        // RFC 3207 §4.2: discard everything learned before TLS. The EHLO sent
        // below rebuilds the capability state from the protected session.
        smtp_client.auth_capabilities = []
        smtp_client.smtputf8 = false
        smtp_client.emit('greeting', 'EHLO')
    }

    smtp_client.on('capabilities', () => {
        client_lib.onCapabilitiesOutbound(smtp_client, secured, connection, c, on_secured)
    })

    smtp_client.on('helo', () => {
        // the EHLO-rejected HELO fallback skips 'capabilities' and its STARTTLS check
        const tls_mode = client_lib.get_tls_mode(smtp_client, c)
        if (!smtp_client.secured && tls_socket.is_tls_mandatory(tls_mode)) {
            return smtp_client.defer(`backend session is unencrypted, but tls=${tls_mode}`)
        }

        if (!c.auth || smtp_client.authenticated) {
            if (smtp_client.is_dead_sender(plugin, connection)) return

            smtp_client.send_command('MAIL', client_lib.get_reverse_path(smtp_client, connection.transaction))
            return
        }

        if (c.auth.type === null || typeof c.auth.type === 'undefined') return // Ignore blank
        if (!client_lib.may_send_auth(smtp_client, c)) {
            return smtp_client.defer('backend AUTH requires TLS, which this session lacks')
        }
        const auth_type = c.auth.type.toLowerCase()
        // This listener runs from the socket line handler; an uncaught
        // throw here crashes the forwarding worker. Route failures
        // through the existing smtp_client 'error' flow (logwarn +
        // call_next) so a misconfigured/hostile upstream degrades to a
        // normal SMTP error path instead.
        if (!smtp_client.auth_capabilities.includes(auth_type)) {
            return smtp_client.emit(
                'error',
                `Auth type "${auth_type}" not supported by server (supports: ${smtp_client.auth_capabilities.join(',')})`,
            )
        }
        switch (auth_type) {
            case 'plain':
                if (!c.auth.user || !c.auth.pass) {
                    return smtp_client.emit('error', 'Must include auth.user and auth.pass for PLAIN auth.')
                }
                logger.debug(`[smtp_client] uuid=${smtp_client.uuid} authenticating as "${c.auth.user}"`)
                smtp_client.send_command(
                    'AUTH',
                    `PLAIN ${utils.base64(`${c.auth.user}\0${c.auth.user}\0${c.auth.pass}`)}`,
                )
                break
            case 'login':
                if (!c.auth.user || !c.auth.pass) {
                    return smtp_client.emit('error', 'Must include auth.user and auth.pass for LOGIN auth.')
                }
                smtp_client.authenticating = true
                smtp_client.on('auth_username', () => smtp_client.send_command(utils.base64(String(c.auth.user))))
                smtp_client.on('auth_password', () => smtp_client.send_command(utils.base64(String(c.auth.pass))))
                smtp_client.send_command('AUTH', 'LOGIN')
                break
            case 'cram-md5':
                return smtp_client.emit('error', `AUTH ${auth_type} not implemented`)
            default:
                return smtp_client.emit('error', `Unknown AUTH type: ${auth_type}`)
        }
    })

    smtp_client.on('auth', () => {
        // if authentication has been handled by plugin(s)
        if (smtp_client.authenticating) return

        if (smtp_client.is_dead_sender(plugin, connection)) return

        smtp_client.authenticated = true
        smtp_client.send_command('MAIL', client_lib.get_reverse_path(smtp_client, connection.transaction))
    })

    // without a verdict, the queue hook may hand the message to outbound, under its own TLS policy
    function defer_if_tls_required() {
        if (!tls_socket.is_tls_mandatory(smtp_client.tls_mode)) return
        smtp_client.call_next(constants.denysoft, 'STARTTLS with the backend failed')
    }

    // these errors only get thrown when the connection is still active
    smtp_client.on('error', (msg) => {
        connection.logwarn(plugin, msg)
        if (smtp_client.command === 'starttls') defer_if_tls_required()
        smtp_client.call_next()
    })

    // these are the errors thrown when the connection is dead
    smtp_client.on('connection-error', (error) => {
        // error contains e.g. "Error: connect ECONNREFUSE"
        logger.error(
            `backend failure: ${new net_utils.Endpoint({ host: smtp_client.host, port: smtp_client.port })} - ${error}`,
        )
        if (c.forwarding_host_pool) {
            get_host_pool(connection, c).failed(smtp_client.host, smtp_client.port)
        }
        // tls_mode is set by STARTTLS, and a certificate can be refused after our EHLO is sent
        if (['starttls', 'ehlo'].includes(smtp_client.command)) defer_if_tls_required()
        smtp_client.call_next()
    })

    callback(null, smtp_client)
}

function get_host_pool(connection, cfg) {
    const { notes } = connection.server
    const hosts = cfg.forwarding_host_pool // 1.2.3.4:420, 5.6.7.8:420
    notes.host_pools ??= new Map()
    if (!notes.host_pools.has(hosts)) {
        connection.logwarn(`creating host_pool from ${hosts}`)
        notes.host_pools.set(hosts, new HostPool(hosts, cfg.dead_forwarding_host_retry_secs, { logger }))
    }
    return notes.host_pools.get(hosts)
}

function get_hostport(connection, cfg) {
    if (cfg.forwarding_host_pool) {
        const host = get_host_pool(connection, cfg).get_host()
        if (host) return host // { host: 1.2.3.4, port: 567 }

        logger.error('[smtp_client] no backend hosts in pool!')
        throw new Error('no backend hosts found in pool!')
    }

    if (cfg.host && cfg.port) return { host: cfg.host, port: cfg.port }

    logger.warn('[smtp_client] forwarding_host_pool or host and port were not found in config file')
    throw new Error('You must specify either forwarding_host_pool or host and port')
}

export default client_lib
export { client_lib as 'module.exports' }
