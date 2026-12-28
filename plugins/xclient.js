// Implementation of XCLIENT protocol
// See http://www.postfix.org/XCLIENT_README.html

import net from 'node:net'

import * as utils from '@haraka/utils'
import DSN from '@haraka/dsn'

import connection_lib from '../connection.js'

const { is_hostname_or_ip } = connection_lib

const printable = (str) => `"${utils.sanitize(str, { replacement: '?' })}"`

// RFC 1891 §5: "+" and two upper-case hex digits stand for one octet
const from_xtext = (str) =>
    str.replace(/(?:\+[0-9A-F]{2})+/g, (octets) => Buffer.from(octets.replaceAll('+', ''), 'hex').toString())

let allowed_hosts = new Set()

export function register() {
    this.load_xclient_hosts()
}

export function load_xclient_hosts() {
    const cfg = this.config.get('xclient.hosts', 'list', () => {
        this.load_xclient_hosts()
    })
    allowed_hosts = new Set(cfg)
}

function xclient_allowed(ip) {
    return ip === '127.0.0.1' || ip === '::1' || allowed_hosts.has(ip)
}

export const hook_capabilities = (next, connection) => {
    if (xclient_allowed(connection.remote.ip)) {
        connection.capabilities.push('XCLIENT NAME ADDR PROTO HELO LOGIN')
    }
    next()
}

// the relay's own AUTH says nothing about the client it forwards
function forget_auth(connection) {
    const { notes, results } = connection
    connection.authheader = undefined
    delete notes.auth_user
    delete notes.auth_passwd
    delete results.store.auth
    if (notes.authentication_results) {
        notes.authentication_results = notes.authentication_results.filter((r) => !r.startsWith('auth='))
    }
}

export function hook_unrecognized_command(next, connection, params) {
    if (params[0] !== 'XCLIENT') return next()

    // XCLIENT is not allowed after transaction start
    if (connection?.transaction) {
        return next(DENY, DSN.proto_unspecified('Mail transaction in progress', 503))
    }

    if (!xclient_allowed(connection?.remote?.ip)) {
        return next(DENY, DSN.proto_unspecified('Not authorized', 550))
    }

    // If we get here - the client is allowed to use XCLIENT
    // Process arguments
    const args = String(params[1]).split(/ /)
    const xclient = {}
    for (const arg of args) {
        const match = /^([^=]+)=([^ ]+)/.exec(arg)
        if (match) {
            match[1] = match[1].toLowerCase()
            match[2] = from_xtext(match[2])
            connection.logdebug(this, `found key=${printable(match[1])} value=${printable(match[2])}`)
            switch (match[1]) {
                case 'destaddr':
                case 'addr': {
                    // IPv6 is prefixed in the XCLIENT protocol
                    let ipv6
                    if ((ipv6 = /^IPV6:(.+)$/i.exec(match[2]))) {
                        // Validate
                        if (net.isIPv6(ipv6[1])) {
                            xclient[match[1]] = ipv6[1].toLowerCase()
                        }
                    } else if (!/\[UNAVAILABLE\]/i.test(match[2])) {
                        // IPv4
                        if (net.isIPv4(match[2])) {
                            xclient[match[1]] = match[2]
                        }
                    }
                    break
                }
                case 'proto':
                    // SMTP or ESMTP
                    if (/^e?smtp$/i.test(match[2])) {
                        xclient[match[1]] = match[2].toLowerCase()
                    } else if (!/\[UNAVAILABLE\]/i.test(match[2])) {
                        connection.logwarn(this, `ignoring invalid proto: ${printable(match[2])}`)
                    }
                    break
                // the remaining fields describe the *client*, not the relay sending XCLIENT
                case 'name':
                case 'helo':
                    if (is_hostname_or_ip(match[2])) {
                        // plugins compare remote.host with lower-case names
                        xclient[match[1]] = match[1] === 'name' ? match[2].toLowerCase() : match[2]
                    } else if (!/\[(UNAVAILABLE|TEMPUNAVAIL)\]/i.test(match[2])) {
                        connection.logwarn(this, `ignoring invalid ${match[1]}: ${printable(match[2])}`)
                    }
                    break
                case 'destport':
                    if (/^\d{1,5}$/.test(match[2]) && Number(match[2]) > 0 && Number(match[2]) <= 65535) {
                        // a number, for the 587/465 auth-required gate in connection.cmd_mail
                        xclient[match[1]] = Number(match[2])
                    } else if (!/\[(UNAVAILABLE|TEMPUNAVAIL)\]/i.test(match[2])) {
                        connection.logwarn(this, `ignoring invalid destport: ${printable(match[2])}`)
                        // unset, it would lift the auth requirement of a 587/465 listener
                        xclient[match[1]] = connection.local.port
                    }
                    break
                case 'login':
                    if (/\[(UNAVAILABLE|TEMPUNAVAIL)\]/i.test(match[2])) break
                    // without its control characters, or with U+FFFD for bytes that aren't
                    // UTF-8, it could equal another user's login
                    if (utils.sanitize(match[2]) === match[2] && !match[2].includes('\uFFFD')) {
                        xclient[match[1]] = match[2]
                    } else {
                        connection.logwarn(this, `ignoring invalid login: ${printable(match[2])}`)
                    }
                    break
                case 'port':
                    break
                default:
                    connection.logwarn(this, `unknown argument: ${printable(arg)}`)
            }
        } else {
            connection.logwarn(this, `unknown argument: ${printable(arg)}`)
        }
    }

    // Abort if we don't have a valid IP address
    if (!xclient.addr) {
        return next(DENY, DSN.proto_invalid_cmd_args('No valid IP address found', 501))
    }

    // Apply changes
    const new_uuid = utils.uuid()
    connection.loginfo(this, `new uuid=${new_uuid}`)
    connection.uuid = new_uuid
    connection.reset_transaction()
    connection.relaying = false
    forget_auth(connection)
    connection.set('remote.ip', xclient.addr)
    connection.set('remote.host', xclient.name ? xclient.name : undefined)
    connection.set('remote.login', xclient.login ? xclient.login : undefined)
    connection.set('hello.host', xclient.helo ? xclient.helo : undefined)
    connection.set('local.ip', xclient.destaddr ? xclient.destaddr : undefined)
    connection.set('local.port', xclient.destport ? xclient.destport : undefined)
    if (xclient.proto) {
        connection.set('hello', 'verb', xclient.proto === 'esmtp' ? 'EHLO' : 'HELO')
    }
    connection.esmtp = xclient.proto === 'esmtp'
    connection.encoding = 'utf8'
    connection.xclient = true
    if (!xclient.name) return next(NEXT_HOOK, 'lookup_rdns')

    next(NEXT_HOOK, 'connect')
}
