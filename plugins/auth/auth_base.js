// Base authentication plugin.
// This cannot be used on its own. You need to inherit from it.
// See plugins/auth/flat_file.js for an example.

// Note: You can disable setting `connection.notes.auth_passwd` by `plugin.blankout_password = true`

import crypto from 'node:crypto'

import * as tlds from '@haraka/tld'
import * as utils from '@haraka/utils'

const AUTH_COMMAND = 'AUTH'
const AUTH_METHOD_CRAM_MD5 = 'CRAM-MD5'
const AUTH_METHOD_PLAIN = 'PLAIN'
const AUTH_METHOD_LOGIN = 'LOGIN'
const LOGIN_STRING1 = 'VXNlcm5hbWU6' //Username: base64 coded
const LOGIN_STRING2 = 'UGFzc3dvcmQ6' //Password: base64 coded

export const hook_capabilities = (next, connection) => {
    // Don't offer AUTH capabilities unless session is encrypted
    if (!connection.tls.enabled) return next()

    const methods = ['PLAIN', 'LOGIN', 'CRAM-MD5']
    connection.capabilities.push(`AUTH ${methods.join(' ')}`)
    connection.notes.allowed_auth_methods = methods
    next()
}

// Override this at a minimum. Run cb(passwd) to provide a password.
export const get_plain_passwd = (user, connection, cb) => cb()

export function hook_unrecognized_command(next, connection, params) {
    const is_auth = params[0].toUpperCase() === AUTH_COMMAND
    if (is_auth && params[1]) {
        return this.select_auth_method(next, connection, params.slice(1).join(' '))
    }
    if (!connection.notes.authenticating) {
        // a bare AUTH still gets RFC 4954's 503 after AUTH or mid-transaction
        if (is_auth) return this.select_auth_method(next, connection, '')
        return next()
    }

    // RFC 4954 §4: "*" cancels the exchange
    if (params[0] === '*' && !params[1]) {
        connection.notes.authenticating = false
        return connection.respond(501, '5.7.0 Authentication cancelled', () => next(OK))
    }

    const am = connection.notes.auth_method
    if (am === AUTH_METHOD_CRAM_MD5 && connection.notes.auth_ticket) {
        return this.auth_cram_md5(next, connection, params)
    }
    if (am === AUTH_METHOD_LOGIN) {
        return this.auth_login(next, connection, params)
    }
    if (am === AUTH_METHOD_PLAIN) {
        return this.auth_plain(next, connection, params)
    }
    next()
}

export function check_plain_passwd(connection, user, passwd, cb) {
    function callback(plain_pw) {
        cb(plain_pw === null ? false : plain_pw === passwd)
    }
    if (this.get_plain_passwd.length == 2) {
        this.get_plain_passwd(user, callback)
    } else if (this.get_plain_passwd.length == 3) {
        this.get_plain_passwd(user, connection, callback)
    } else {
        throw 'Invalid number of arguments for get_plain_passwd'
    }
}

export function check_cram_md5_passwd(connection, user, passwd, cb) {
    function callback(plain_pw, opts) {
        if (plain_pw == null) return cb(false, Number.isInteger(opts?.code) ? opts : undefined)

        const hmac = crypto.createHmac('md5', plain_pw.toString())
        hmac.update(connection.notes.auth_ticket)

        if (hmac.digest('hex') === passwd) return cb(true)

        cb(false)
    }
    if (this.get_plain_passwd.length == 2) {
        this.get_plain_passwd(user, callback)
    } else if (this.get_plain_passwd.length == 3) {
        this.get_plain_passwd(user, connection, callback)
    } else {
        throw 'Invalid number of arguments for get_plain_passwd'
    }
}

export function check_user(next, connection, credentials, method) {
    const plugin = this
    connection.notes.authenticating = false
    const [user, passwd] = credentials
    // Extra fields mean extra NULs in a PLAIN response (RFC 4616 allows exactly
    // authzid, authcid, passwd). RFC 4616 permits CR/LF in credentials; reject
    // them anyway because plugins relay credentials to line-based backends.
    if (credentials.length !== 2 || !(user && passwd) || /[\r\n\0]/.test(`${user}${passwd}`)) {
        connection.respond(504, 'Invalid AUTH string', () => {
            connection.reset_transaction(() => next(OK))
        })
        return
    }

    // plugins.js moves on when a hook times out, and by then the client has its reply
    const hook = connection.current_hook
    const started = Date.now()
    function hook_ended() {
        if (connection.current_hook === hook) return false
        connection.lognotice(plugin, 'ignoring an AUTH result that came after the hook ended')
        return true
    }

    // valid: (true|false)
    // opts: ({ message, code }|String)
    function passwd_ok(valid, opts) {
        if (hook_ended()) return

        const status_code = (typeof opts === 'object' && opts.code) || (valid ? 235 : 535)
        const status_message =
            (typeof opts === 'object' ? opts.message : opts) ||
            (valid ? '2.7.0 Authentication successful' : '5.7.8 Authentication failed')

        // The AUTH username is attacker-controlled (base64-decoded). Strip
        // control chars before it is stored in notes or emitted into the
        // Authentication-Results header (header injection).
        // eslint-disable-next-line no-control-regex
        const safe_user = String(credentials[0] ?? '').replace(/[\x00-\x1f\x7f]/g, '')

        if (valid) {
            connection.relaying = true
            connection.results.add({ name: 'relay' }, { pass: plugin.name })

            connection.results.add(
                { name: 'auth' },
                {
                    pass: plugin.name,
                    method,
                    user: safe_user,
                },
            )

            connection.respond(status_code, status_message, () => {
                connection.authheader = '(authenticated bits=0)\n'
                connection.auth_results(`auth=pass (${method.toLowerCase()})`)
                connection.notes.auth_user = safe_user
                if (!plugin.blankout_password) connection.notes.auth_passwd = credentials[1]
                next(OK)
            })
            return
        }

        // a 4xx means the backend could not check the password: not a failed guess
        if (status_code >= 400 && status_code < 500) {
            connection.results.add({ name: 'auth' }, { err: `${plugin.name}/${method}: ${status_message}` })
            connection.auth_results(`auth=temperror (${method.toLowerCase()})`)
            connection.respond(status_code, status_message, () => {
                connection.reset_transaction(() => next(OK))
            })
            return
        }

        if (!connection.notes.auth_fails) connection.notes.auth_fails = 0

        connection.notes.auth_fails++
        connection.results.add({ name: 'auth' }, { fail: `${plugin.name}/${method}` })

        let delay = Math.pow(2, connection.notes.auth_fails - 1)
        if (plugin.timeout) {
            // answer before the hook times out, which would report the refusal as temporary
            const elapsed = Math.round((Date.now() - started) / 1000)
            delay = Math.min(delay, Math.max(0, plugin.timeout - 1 - elapsed))
        }
        connection.lognotice(plugin, `delaying for ${delay} seconds`)
        connection.auth_results(`auth=fail (${method.toLowerCase()}) smtp.auth=${utils.auth_results_value(safe_user)}`)
        setTimeout(() => {
            if (hook_ended()) return
            connection.respond(status_code, status_message, () => {
                connection.reset_transaction(() => next(OK))
            })
        }, delay * 1000)
    }

    if (method === AUTH_METHOD_PLAIN || method === AUTH_METHOD_LOGIN) {
        plugin.check_plain_passwd(connection, credentials[0], credentials[1], passwd_ok)
    } else if (method === AUTH_METHOD_CRAM_MD5) {
        plugin.check_cram_md5_passwd(connection, credentials[0], credentials[1], passwd_ok)
    }
}

export function select_auth_method(next, connection, method) {
    const split = method.split(/\s+/)
    method = split.shift().toUpperCase()
    // RFC 3207 §4.2 discards all pre-TLS state, so AUTH must happen inside TLS
    if (!connection.tls.enabled) {
        return connection.respond(530, '5.7.0 Must issue a STARTTLS command first', () => next(OK))
    }
    if (!connection.notes.allowed_auth_methods) return next()

    // RFC 4954 §4: 503 whatever the mechanism, so check before the method
    if (connection.notes.auth_user) {
        return connection.respond(503, '5.5.1 Already authenticated', () => next(OK))
    }
    if (connection.transaction) {
        return connection.respond(503, '5.5.1 AUTH not permitted during a mail transaction', () => next(OK))
    }

    if (!connection.notes.allowed_auth_methods.includes(method)) return next()

    if (connection.notes.authenticating) return next(DENYDISCONNECT, 'bad protocol')

    connection.notes.authenticating = true
    connection.notes.auth_method = method
    // an exchange that was cancelled or refused can leave these behind
    connection.notes.auth_plain_asked_login = false
    connection.notes.auth_login_asked_login = false
    connection.notes.auth_login_userlogin = null

    if (method === AUTH_METHOD_PLAIN) return this.auth_plain(next, connection, split)
    if (method === AUTH_METHOD_LOGIN) return this.auth_login(next, connection, split)
    if (method === AUTH_METHOD_CRAM_MD5) return this.auth_cram_md5(next, connection)
}

export function auth_plain(next, connection, params) {
    // one parameter given on line, either:
    //    AUTH PLAIN <param> or
    //    AUTH PLAIN\n
    //...
    //    <param>
    if (params[0]) {
        connection.notes.auth_plain_asked_login = false
        const credentials = utils.unbase64(params[0]).split(/\0/)
        credentials.shift() // Discard authid
        this.check_user(next, connection, credentials, AUTH_METHOD_PLAIN)
        return
    }

    if (connection.notes.auth_plain_asked_login) {
        return next(DENYDISCONNECT, 'bad protocol')
    }

    connection.respond(334, ' ', () => {
        connection.notes.auth_plain_asked_login = true
        next(OK)
    })
}

export function auth_login(next, connection, params) {
    if (
        (!connection.notes.auth_login_asked_login && params[0]) ||
        (connection.notes.auth_login_asked_login && connection.notes.auth_login_userlogin == null)
    ) {
        if (!params[0]) return next(DENYDISCONNECT, 'bad protocol')

        const login = utils.unbase64(params[0])
        connection.respond(334, LOGIN_STRING2, () => {
            connection.notes.auth_login_userlogin = login
            connection.notes.auth_login_asked_login = true
            next(OK)
        })
        return
    }

    if (connection.notes.auth_login_userlogin != null) {
        const credentials = [connection.notes.auth_login_userlogin, utils.unbase64(params[0])]

        connection.notes.auth_login_userlogin = null
        connection.notes.auth_login_asked_login = false

        return this.check_user(next, connection, credentials, AUTH_METHOD_LOGIN)
    }

    connection.respond(334, LOGIN_STRING1, () => {
        connection.notes.auth_login_asked_login = true
        next(OK)
    })
}

export function auth_cram_md5(next, connection, params) {
    if (params) {
        const credentials = utils.unbase64(params[0]).split(' ')
        return this.check_user(next, connection, credentials, AUTH_METHOD_CRAM_MD5)
    }

    const ticket = `<${crypto.randomBytes(16).toString('hex')}.${this.hexi(Date.now())}@${connection.local.host}>`

    connection.loginfo(this, `ticket: ${ticket}`)
    connection.respond(334, utils.base64(ticket), () => {
        connection.notes.auth_ticket = ticket
        next(OK)
    })
}

export const hexi = (number) => String(Math.abs(parseInt(number)).toString(16))

// a seam, so tests can hold or fail the TLD list load
export const tlds_ready = () => tlds.ready

// a failed load would otherwise be an unhandled rejection that stops Haraka;
// constrain_sender answers DENYSOFT for it instead
tlds.ready.catch(() => {})

export function constrain_sender(next, connection, params) {
    // Inheriting plugins declare this in different sections: flat_file uses
    // `+core.constrain_sender`, auth_vpopmaild uses `+main.constrain_sender`.
    // Only the declared section is populated, so consult both.
    const constrain = this?.cfg?.main?.constrain_sender ?? this?.cfg?.core?.constrain_sender
    if (constrain === false) return next()

    const au = connection.results.get('auth')?.user
    if (!au) return next()

    const ad = /@/.test(au) ? au.split('@').pop() : null
    const ed = params[0].host

    if (!ed) return next()

    // the TLD lists load asynchronously; before then every domain reduces to null
    this.tlds_ready().then(
        () => {
            // a domain without a public suffix (corp.local) has no organizational
            // domain, and null === null would match any two such domains
            const envelope_od = tlds.get_organizational_domain(ed) ?? ed.toLowerCase()

            if (!ad) {
                const domains = this.haraka_require('domains.mjs')
                if (domains.kind(ed) === 'local' || domains.kind(envelope_od) === 'local') return next()
                return next(DENY, `Envelope domain '${envelope_od}' isn't a local domain`)
            }

            const auth_od = tlds.get_organizational_domain(ad) ?? ad.toLowerCase()
            if (auth_od === envelope_od) return next()

            next(DENY, `Envelope domain '${envelope_od}' doesn't match AUTH domain '${auth_od}'`)
        },
        (err) => {
            connection.logerror(this, `TLD lists failed to load: ${err.message}`)
            next(DENYSOFT, 'Unable to verify the envelope domain')
        },
    )
}
