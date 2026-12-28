// Proxy AUTH requests selectively by domain

import * as utils from '@haraka/utils'
import * as net_utils from '@haraka/net-utils'

import smtp_client from '../../smtp_client.js'
import tls_socket from '../../tls_socket.js'

const { is_oversized_reply } = smtp_client

const smtp_regexp = /^(\d{3})([ -])(.*)/

// RFC 4954 §6: a backend that never judged the password is a temporary failure
const BACKEND_DOWN = { code: 454, message: '4.7.0 Temporary authentication failure' }

export function register() {
    this.inherits('auth/auth_base')
}

export const hook_capabilities = (next, connection) => {
    if (connection.tls.enabled) {
        const methods = ['PLAIN', 'LOGIN']
        connection.capabilities.push(`AUTH ${methods.join(' ')}`)
        connection.notes.allowed_auth_methods = methods
    }
    next()
}

export function check_plain_passwd(connection, user, passwd, cb) {
    const match = /@([^@]+)$/.exec(user)
    if (!match) {
        connection.logerror(this, `AUTH user="${user}" error="not in required format"`)
        return cb(false)
    }
    const domain = match[1].toLowerCase()

    const { domains } = this.config.get('auth_proxy.ini')

    const route = Object.hasOwn(domains ?? {}, domain) ? domains[domain] : undefined
    const hosts = typeof route === 'string' ? route.split(/[,; ]/) : Array.isArray(route) ? route : null

    if (!hosts?.length) {
        connection.logerror(this, `AUTH user="${user}" error="domain '${domain}' is not defined"`)
        return cb(false)
    }

    this.try_auth_proxy(connection, hosts, user, passwd, cb)
}

export const connect_backend = (options) => tls_socket.connect(options)

// rejected: did any host tried so far refuse the credentials? undefined before the first
export function try_auth_proxy(connection, hosts, user, passwd, cb, rejected) {
    if (typeof hosts === 'string') hosts = [hosts]
    if (!hosts?.length) return rejected === false ? cb(false, BACKEND_DOWN) : cb(false)

    const self = this
    // Take the head without mutating the caller's array: hosts may be the cached
    // config route, and shift() would consume it across authentication attempts.
    const [current, ...remaining] = hosts
    let ep
    try {
        ep = net_utils.Endpoint.parse(current, 25)
    } catch (err) {
        connection.logerror(this, `invalid host: ${err.message}`)
        return this.try_auth_proxy(connection, remaining, user, passwd, cb, rejected ?? false)
    }
    const { host, port } = ep
    let methods = []
    let auth_complete = false
    let auth_success = false
    let refused = false
    let command = 'connect'
    let response = []
    let secure = false
    // verified by default: Node verified backend certificates before tls= existed
    const tls_mode = tls_socket.get_tls_mode(this.config.get('auth_proxy.ini')?.main, 'verified')

    const socket = this.connect_backend({ host, port })
    net_utils.add_line_processor(socket)
    connection.logdebug(this, `attempting connection to host=${host} port=${port}`)
    socket.setTimeout(30 * 1000)
    socket.on('connect', () => {})
    socket.on('close', () => {
        if (!auth_complete) {
            // Try next host
            return this.try_auth_proxy(connection, remaining, user, passwd, cb, rejected || refused)
        }
        connection.loginfo(this, `AUTH user="${user}" host="${host}" success=${auth_success}`)
        cb(auth_success)
    })
    socket.on('timeout', () => {
        connection.logerror(this, 'connection timed out')
        socket.destroy()
    })
    socket.on('error', (err) => {
        connection.logerror(this, `connection failed to host ${host}: ${err}`)
        socket.end()
    })
    socket.send_command = function (cmd, data) {
        let line = cmd + (data ? ` ${data}` : '')
        if (cmd === 'dot') {
            line = '.'
        }
        // Don't leak proxied SASL credentials (AUTH PLAIN <base64>) to logs
        const safe = line.replace(/^(AUTH\s+\S+\s+).+$/i, '$1[redacted]')
        connection.logprotocol(self, `C: ${safe}`)
        command = cmd.toLowerCase()
        this.write(`${line}\r\n`)
        // Clear response buffer from previous command
        response = []
    }
    socket.on('line', function (line) {
        connection.logprotocol(self, `S: ${line}`)
        const matches = smtp_regexp.exec(line)
        if (!matches) {
            connection.logerror(self, `unrecognised response: ${line}`)
            socket.end()
            return
        }

        const code = matches[1]
        const cont = matches[2]
        const rest = matches[3]
        response.push(rest)
        if (is_oversized_reply(response)) {
            connection.logerror(self, `oversized reply to ${command} from ${host}`)
            socket.destroy()
            return
        }
        if (cont !== ' ') return

        connection.logdebug(self, `command state: ${command}`)
        if (command === 'ehlo') {
            if (code.startsWith('5')) {
                // EHLO command rejected; abort
                socket.send_command('QUIT')
                return
            }
            // RFC 5321 §2.4: EHLO keywords are case-insensitive. Every
            // capability is read before acting so STARTTLS wins over AUTH
            // whatever order the backend lists them in.
            const capabilities = response.map((cap) => cap.trim().toUpperCase())
            if (!secure && tls_mode !== 'none') {
                if (!capabilities.includes('STARTTLS')) {
                    connection.logerror(self, `${host} offers no STARTTLS, not sending credentials (tls=${tls_mode})`)
                    socket.send_command('QUIT')
                    return
                }
                this.on('secure', () => {
                    if (secure) return
                    secure = true
                    socket.send_command('EHLO', connection.local.host)
                })
                socket.send_command('STARTTLS')
                return
            }
            const auth = capabilities.find((cap) => cap.startsWith('AUTH '))
            if (auth) {
                methods = auth.split(/\s+/).slice(1)
                connection.logdebug(self, `found supported AUTH methods: ${methods}`)
                // Prefer PLAIN as it's easiest
                if (methods.includes('PLAIN')) {
                    socket.send_command('AUTH', `PLAIN ${utils.base64(`\0${user}\0${passwd}`)}`)
                } else if (methods.includes('LOGIN')) {
                    socket.send_command('AUTH', 'LOGIN')
                } else {
                    connection.logdebug(self, 'no compatible AUTH methods')
                    socket.send_command('QUIT')
                }
                return
            }
        }
        if (command === 'auth') {
            // Handle LOGIN
            if (code.startsWith('3') && response[0] === 'VXNlcm5hbWU6') {
                // Write to the socket directly to keep the state at 'auth'
                this.write(`${utils.base64(user)}\r\n`)
                response = []
                return
            } else if (code.startsWith('3') && response[0] === 'UGFzc3dvcmQ6') {
                this.write(`${utils.base64(passwd)}\r\n`)
                response = []
                return
            }
            if (code.startsWith('4')) {
                connection.logerror(self, `temporary AUTH failure: ${line.trimEnd()}`)
                socket.send_command('QUIT')
                return
            }
            if (code.startsWith('5')) {
                refused = true
                // Initial attempt failed; strip domain and retry.
                const u = /^([^@]+)@.+$/.exec(user)
                if (u) {
                    user = u[1]
                    if (methods.includes('PLAIN')) {
                        socket.send_command('AUTH', `PLAIN ${utils.base64(`\0${user}\0${passwd}`)}`)
                    } else if (methods.includes('LOGIN')) {
                        socket.send_command('AUTH', 'LOGIN')
                    }
                    return
                } else {
                    // Don't attempt any other hosts
                    auth_complete = true
                }
            }
        }
        if (/^[345]/.test(code)) {
            // Got an unhandled error
            connection.logdebug(self, `error: ${line}`)
            socket.send_command('QUIT')
            return
        }
        switch (command) {
            case 'starttls':
                // RFC 3207 §4: the 220 would land in the TLS handshake
                if (code !== '220') {
                    connection.logerror(self, `unexpected STARTTLS reply: ${line.trimEnd()}`)
                    socket.send_command('QUIT')
                    break
                }
                this.upgrade({ rejectUnauthorized: tls_mode === 'verified' })
                break
            case 'connect':
                socket.send_command('EHLO', connection.local.host)
                break
            case 'auth':
                auth_complete = true
                // RFC 4954 §6: only 235 means the credentials were accepted
                auth_success = code === '235'
                if (!auth_success) connection.logerror(self, `unexpected AUTH reply: ${line.trimEnd()}`)
                socket.send_command('QUIT')
                break
            case 'ehlo':
            case 'helo':
            case 'quit':
                socket.end()
                break
            default:
                throw new Error(`[auth/auth_proxy] unknown command: ${command}`)
        }
    })
}
