'use strict'
// Base class for plugins that use config/host_list

const net = require('node:net')

const hostname_re = /^[a-z0-9._-]+$/i

// config/host_list mixes names and regexes: an entry that can't be a host
// name or an address literal is a regex
function is_regex(entry) {
    if (hostname_re.test(entry)) return false
    const literal = /^\[(?:ipv6:)?(.+)\]$/i.exec(entry)
    return !(literal && net.isIP(literal[1]))
}

exports.load_host_list = function () {
    const reload = () => this.load_host_list()
    const names = Object.create(null)
    const patterns = []

    for (const entry of this.config.get('host_list', 'list', reload)) {
        if (is_regex(entry)) patterns.push(entry)
        else names[entry.toLowerCase()] = true
    }

    const legacy = this.config.get('host_list_regex', 'list', reload)
    if (legacy.length) this.logwarn('config/host_list_regex is deprecated, move its entries into config/host_list')

    this.host_list = names
    this.hl_re = this.compile_host_regex([...patterns, ...legacy])
}

// one bad regex must not take the rest of the domains down with it
exports.compile_host_regex = function (patterns) {
    const valid = patterns.filter((pattern) => {
        try {
            new RegExp(pattern)
            return true
        } catch (err) {
            this.logerror(`config/host_list: skipping ${pattern}: ${err.message}`)
            return false
        }
    })
    return valid.length ? new RegExp(`^(?:${valid.join('|')})$`, 'i') : null
}

exports.hook_mail = function (next, connection, params) {
    const txn = connection?.transaction
    if (!txn) return

    const email = params[0].address
    if (!email) {
        txn.results.add(this, { skip: 'mail_from.null', emit: true })
        return next()
    }

    const domain = params[0].host.toLowerCase()

    const anti_spoof = this.config.get('host_list.anti_spoof') || false

    if (this.in_host_list(domain, connection) || this.in_host_regex(domain, connection)) {
        if (anti_spoof && !connection.relaying) {
            txn.results.add(this, { fail: 'mail_from.anti_spoof' })
            return next(DENY, `Mail from domain '${domain}' is not allowed from your host`)
        }
        txn.results.add(this, { pass: 'mail_from' })
        txn.notes.local_sender = true
        return next()
    }

    txn.results.add(this, { msg: 'mail_from!local' })
    return next()
}

exports.in_host_list = function (domain, connection) {
    this.logdebug(connection, `checking ${domain} in config/host_list`)
    return !!this.host_list[domain]
}

exports.in_host_regex = function (domain, connection) {
    if (!this.hl_re) return false

    this.logdebug(connection, `checking ${domain} against config/host_list regexes`)

    return this.hl_re.test(domain)
}
