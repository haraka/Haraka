'use strict'
// Routing lanes: the plugin that decides where each recipient goes. See docs/Routing-Lanes.md.

const constants = require('@haraka/constants')
const Notes = require('@haraka/notes')

const logger = require('./logger')
const plugins = require('./plugins')

function lane(name) {
    return name ? plugins.registered_lanes[name] : undefined
}

exports.owned_by = (name) => (plugin) => plugin === name

exports.routed_by_dns = (name) => !name || name === 'outbound'

// A lane owner's get_mx and queue hooks run only for its own lane.
exports.owns_no_lane = (plugin) => !plugins.registered_lanes[plugin]

function forget(rcpt) {
    delete rcpt.lane
    delete rcpt.lane_key
}

exports.choice_in = (msg) => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return
    if ('lane' in msg || 'key' in msg) return msg
}

// Returns a reason to defer the recipient, or nothing once its lane is set.
// Only the accepting plugin's answer counts: a lane left on the recipient by another is cleared.
exports.assign = (transaction, rcpt, accepted_by, { lane: named, key } = {}) => {
    forget(rcpt)
    if (!accepted_by) return

    const name = named ?? (lane(accepted_by.name) ? accepted_by.name : undefined)
    if (!name) {
        if (key !== undefined) accepted_by.logwarn(`ignored key for ${rcpt}: name a lane, or register one`)
        return
    }
    rcpt.lane = name
    if (key !== undefined) rcpt.lane_key = key

    if (!lane(rcpt.lane)) {
        const reason = `lane ${rcpt.lane} is not available`
        forget(rcpt)
        return reason
    }

    // SMTP gives a message one final reply, so a lane that delivers in the session can't share it.
    // discard delivers nothing, so it shares with anything.
    for (const other of transaction.rcpt_to) {
        if (other === rcpt || !other.lane || other.lane === rcpt.lane) continue
        if (rcpt.lane === 'discard' || other.lane === 'discard') continue
        if (lane(rcpt.lane).exclusive || lane(other.lane).exclusive) {
            forget(rcpt)
            return 'Split transaction, retry soon'
        }
    }
}

exports.shares = (transaction, relaying) => {
    const { rcpt_to } = transaction
    if (!rcpt_to.some((r) => r.lane)) return

    const discard = rcpt_to.filter((r) => r.lane === 'discard')
    const kept = rcpt_to.filter((r) => r.lane !== 'discard')
    const shares = [{ kind: 'discard', rcpts: discard }]

    const exclusive = kept.find((r) => lane(r.lane)?.exclusive)
    if (exclusive) {
        shares.push({ kind: 'exclusive', lane: exclusive.lane, rcpts: kept })
        return shares
    }

    shares.push({ kind: relaying ? 'relay' : 'inbound', rcpts: kept.filter((r) => !r.lane) })
    // last, so relayed recipients that no queue_outbound hook takes can join it
    shares.push({ kind: 'outbound', rcpts: kept.filter((r) => r.lane) })
    return shares
}

// outbound groups recipients by lane, key and domain, so a queue file has one lane
exports.delivery_key = (rcpt) => JSON.stringify([rcpt.lane ?? null, rcpt.lane_key ?? null, rcpt.host])

// Stands in for an HMailItem so the owner's get_mx can be asked before the queue file exists.
class RouteCheck {
    constructor(transaction, rcpts) {
        const [{ lane, lane_key, host }] = rcpts
        this.uuid = transaction.uuid
        this.notes = new Notes()
        this.todo = {
            domain: host,
            rcpt_to: rcpts,
            lane,
            lane_key,
            mail_from: transaction.mail_from,
            notes: transaction.notes,
            uuid: transaction.uuid,
        }
    }

    run() {
        return new Promise((resolve) => {
            this.get_mx_respond = (retval) => resolve(retval)
            plugins.run_hooks('get_mx', this, this.todo.domain, exports.owned_by(this.todo.lane))
        })
    }
}
logger.add_log_methods(RouteCheck)

// Asked before the client gets 250, so a lane its owner can't route is deferred by the
// sender instead of sitting in our queue until it bounces.
exports.unrouted = async (transaction, rcpts) => {
    const groups = new Map()
    for (const rcpt of rcpts) {
        if (exports.routed_by_dns(rcpt.lane)) continue
        const key = exports.delivery_key(rcpt)
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(rcpt)
    }

    for (const group of groups.values()) {
        const { lane: name, host } = group[0]
        if (!lane(name)?.owner) return `No plugin owns lane ${name}`
        const retval = await new RouteCheck(transaction, group).run()
        if (retval !== constants.ok) return `Lane ${name} has no route for ${host}`
    }
}
