// Auth against vpopmaild

import net from 'node:net'

import * as net_utils from '@haraka/net-utils'

// vpopmaild is line-based and splits commands on whitespace, so a credential
// holding either would inject commands into the (possibly sysadmin) session.
// eslint-disable-next-line no-control-regex
const is_protocol_safe = (str) => typeof str === 'string' && !/[\s\x00-\x1f\x7f]/.test(str)

// RFC 4954 §6: an unavailable backend is a temporary failure, not a wrong password
const BACKEND_DOWN = { code: 454, message: '4.7.0 Temporary authentication failure' }

export function register() {
    this.inherits('auth/auth_base')
    this.blankout_password = true

    this.load_vpopmaild_ini()

    if (this.cfg.main.constrain_sender) {
        this.register_hook('mail', 'constrain_sender')
    }
}

export function load_vpopmaild_ini() {
    this.cfg = this.config.get(
        'auth_vpopmaild.ini',
        {
            booleans: ['+main.constrain_sender'],
        },
        () => {
            this.load_vpopmaild_ini()
        },
    )
}

export function hook_capabilities(next, connection) {
    if (!connection.tls.enabled) return next()

    const methods = ['PLAIN', 'LOGIN']
    if (this.cfg.main.sysadmin) methods.push('CRAM-MD5')

    connection.capabilities.push(`AUTH ${methods.join(' ')}`)
    connection.notes.allowed_auth_methods = methods

    next()
}

export function check_plain_passwd(connection, user, passwd, cb) {
    if (!is_protocol_safe(user) || !is_protocol_safe(passwd)) {
        connection.lognotice(this, 'AUTH rejected: whitespace or control chars in credentials')
        return cb(false)
    }

    let chunk_count = 0
    let auth_success = false
    let slogin_sent = false
    let verdict = false

    const socket = this.get_vpopmaild_socket(user)
    socket.setEncoding('utf8')

    socket.on('data', (chunk) => {
        chunk_count++
        if (chunk_count === 1) {
            if (/^\+OK/.test(chunk)) {
                slogin_sent = true
                socket.write(`slogin ${user} ${passwd}\n\r`)
                return
            }
            socket.end()
        }
        if (chunk_count === 2) {
            verdict = slogin_sent
            if (verdict && /^\+OK/.test(chunk)) {
                // slogin reply
                auth_success = true
                socket.write('quit\n\r')
            }
            socket.end() // disconnect
        }
    })

    socket.once('close', () => {
        if (!verdict) {
            connection.logerror(this, `AUTH user="${user}" vpopmaild unavailable`)
            return cb(false, BACKEND_DOWN)
        }
        connection.loginfo(this, `AUTH user="${user}" success=${auth_success}`)
        cb(auth_success)
    })
}

export function get_sock_opts(user) {
    const opts = {
        port: 89,
        host: '127.0.0.1',
        sysadmin: undefined,
    }

    const domain = user.split('@')[1]
    const sect = domain && Object.hasOwn(this.cfg, domain) ? this.cfg[domain] : this.cfg.main

    if (sect.port) opts.port = sect.port
    if (sect.host) opts.host = sect.host
    if (sect.sysadmin) opts.sysadmin = sect.sysadmin

    this.logdebug(`sock: ${new net_utils.Endpoint({ host: opts.host, port: opts.port })}`)
    return opts
}

export function get_vpopmaild_socket(user) {
    const { port, host } = this.get_sock_opts(user)

    const socket = new net.Socket()
    socket.connect(port, host)
    // one deadline for the whole session, ahead of the hook's (this.timeout=0: none), so
    // the verdict never arrives after the hook has answered
    const deadline = setTimeout(() => socket.emit('timeout'), this.timeout ? this.timeout * 900 : 300 * 1000)
    socket.once('close', () => clearTimeout(deadline))
    socket.setEncoding('utf8')

    socket.on('timeout', () => {
        this.logerror('vpopmaild connection timed out')
        socket.destroy()
    })
    socket.on('error', (err) => {
        this.logerror(`vpopmaild connection failed: ${err}`)
        socket.end()
    })
    socket.on('connect', () => {
        this.logdebug('vpopmail connected')
    })
    return socket
}

export function get_plain_passwd(user, connection, cb) {
    if (!is_protocol_safe(user)) {
        this.lognotice('AUTH rejected: whitespace or control chars in username')
        return cb(null)
    }

    const { sysadmin } = this.get_sock_opts(user)
    if (!sysadmin) {
        this.logerror('missing sysadmin credentials')
        return cb(null)
    }

    const socket = this.get_vpopmaild_socket(user)

    // only the first colon separates, the password may hold others
    const [, sys_user, sys_pass] = /^([^:]*):?(.*)$/.exec(sysadmin)
    let plain_pass = null
    let chunk_count = 0
    let user_info = ''
    let looked_up = false

    socket.on('data', (chunk) => {
        chunk_count++
        this.logdebug(`${chunk_count}\t${chunk}`)
        if (chunk_count === 1) {
            if (/^\+OK/.test(chunk)) {
                socket.write(`slogin ${sys_user} ${sys_pass}\n\r`)
                return
            }
            this.logerror('no ok to start')
            socket.end() // disconnect
        }
        // slogin reply
        if (chunk_count === 2) {
            if (/^\+OK/.test(chunk)) {
                this.logdebug('login success, getting user info')
                socket.write(`user_info ${user}\n\r`)
                return
            }
            this.logerror('syadmin login failed')
            socket.end() // disconnect
        }
        if (chunk_count > 2) {
            if (plain_pass !== null) return
            user_info += chunk
            if (/^-ERR/.test(user_info)) {
                looked_up = true
                this.lognotice(`get_plain failed: ${user_info}`)
                socket.end() // disconnect
                return
            }
            // a TCP chunk can end mid-line, so match only a newline-terminated line
            const pass = user_info.match(/^clear_text_password[ \t]+(\S+)[ \t]*\r?\n/m)
            if (pass) {
                looked_up = true
                plain_pass = pass[1]
                socket.write('quit\n\r')
                return
            }
            if (/^\.\r?$/m.test(user_info)) {
                looked_up = true
                this.lognotice('get_plain failed: no clear_text_password in user_info')
                socket.end()
            }
        }
    })
    socket.once('close', () => {
        if (!looked_up) return cb(null, BACKEND_DOWN)
        cb(plain_pass ? plain_pass.toString() : plain_pass)
    })
}
