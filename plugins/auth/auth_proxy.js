// Proxy AUTH requests selectively by domain

const utils = require('haraka-utils')
const net_utils = require('haraka-net-utils')

const { is_oversized_reply } = require('../../smtp_client')
const tls_socket = require('../../tls_socket')

const smtp_regexp = /^(\d{3})([ -])(.*)/

exports.register = function () {
    this.inherits('auth/auth_base')
    this.load_tls_ini()
}

exports.load_tls_ini = function () {
    this.tls_cfg = this.config.get('tls.ini', () => {
        this.load_tls_ini()
    })
}

exports.hook_capabilities = (next, connection) => {
    if (connection.tls.enabled) {
        const methods = ['PLAIN', 'LOGIN']
        connection.capabilities.push(`AUTH ${methods.join(' ')}`)
        connection.notes.allowed_auth_methods = methods
    }
    next()
}

exports.check_plain_passwd = function (connection, user, passwd, cb) {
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

exports.connect_backend = (options) => tls_socket.connect(options)

exports.try_auth_proxy = function (connection, hosts, user, passwd, cb) {
    if (typeof hosts === 'string') hosts = [hosts]
    if (!hosts?.length) return cb(false)

    const self = this
    // Take the head without mutating the caller's array: hosts may be the cached
    // config route, and shift() would consume it across authentication attempts.
    const [current, ...remaining] = hosts
    let ep
    try {
        ep = net_utils.Endpoint.parse(current, 25)
    } catch (err) {
        connection.logerror(this, `invalid host: ${err.message}`)
        return this.try_auth_proxy(connection, remaining, user, passwd, cb)
    }
    const { host, port } = ep
    let methods = []
    let auth_complete = false
    let auth_success = false
    let command = 'connect'
    let response = []
    let secure = false

    const socket = this.connect_backend({ host, port })
    net_utils.add_line_processor(socket)
    connection.logdebug(this, `attempting connection to host=${host} port=${port}`)
    socket.setTimeout(30 * 1000)
    socket.on('connect', () => {})
    socket.on('close', () => {
        if (!auth_complete) {
            // Try next host
            return this.try_auth_proxy(connection, remaining, user, passwd, cb)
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

        let key
        let cert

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
            if (!secure && capabilities.includes('STARTTLS')) {
                // Opportunistic TLS: a client does not need its own
                // certificate to negotiate TLS, so always STARTTLS when
                // the backend offers it. The local key/cert are only
                // attached if configured (mutual TLS), not required.
                /* eslint no-useless-assignment: 0 */
                key = self.config.get(self.tls_cfg.main.key || 'tls_key.pem', 'binary')
                cert = self.config.get(self.tls_cfg.main.cert || 'tls_cert.pem', 'binary')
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
            if (code.startsWith('5')) {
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
                this.upgrade({ key, cert })
                break
            case 'connect':
                socket.send_command('EHLO', connection.local.host)
                break
            case 'auth':
                // AUTH was successful
                auth_complete = true
                auth_success = true
                socket.send_command('QUIT')
                break
            case 'ehlo':
            case 'helo':
            case 'quit':
                socket.end()
                break
            default:
                // a throw here would escape the socket handler and kill the worker
                connection.logerror(self, `unexpected reply to ${command}: ${line}`)
                socket.destroy()
        }
    })
}
