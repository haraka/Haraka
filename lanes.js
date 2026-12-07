'use strict'
// Routing lanes: the plugin that delivers each recipient. See docs/Routing-Lanes.md.

const constants = require('@haraka/constants')
const Notes = require('@haraka/notes')

const logger = require('./logger')
const plugins = require('./plugins')

function lane(name) {
    return name ? plugins.registered_lanes[name] : undefined
}

function forget(rcpt) {
    delete rcpt.lane
    delete rcpt.lane_key
}

// Returns a reason to defer the recipient, or nothing once its lane is set.
exports.assign = (transaction, rcpt, accepted_by) => {
    if (!accepted_by) return forget(rcpt)

    if (!rcpt.lane && lane(accepted_by.name)) rcpt.lane = accepted_by.name
    if (!rcpt.lane) return

    if (!lane(rcpt.lane)) {
        const reason = `lane ${rcpt.lane} is not available`
        forget(rcpt)
        return reason
    }

    // SMTP has one reply to DATA, so a lane that delivers in the session can't share it.
    for (const other of transaction.rcpt_to) {
        if (other === rcpt || !other.lane || other.lane === rcpt.lane) continue
        if (lane(rcpt.lane).exclusive || lane(other.lane).exclusive) {
            forget(rcpt)
            return 'Split transaction, retry soon'
        }
    }
}

exports.shares = (transaction, relaying) => {
    const { rcpt_to } = transaction
    if (!rcpt_to.some((r) => r.lane)) return

    const exclusive = rcpt_to.find((r) => lane(r.lane)?.exclusive)
    if (exclusive) return [{ kind: 'consumer', lane: exclusive.lane, rcpts: rcpt_to }]

    const consumers = new Map()
    const laneless = []
    const outbound = []
    for (const rcpt of rcpt_to) {
        if (!rcpt.lane) {
            laneless.push(rcpt)
        } else if (lane(rcpt.lane)?.consumer) {
            if (!consumers.has(rcpt.lane)) consumers.set(rcpt.lane, [])
            consumers.get(rcpt.lane).push(rcpt)
        } else {
            outbound.push(rcpt)
        }
    }

    const shares = []
    for (const [name, rcpts] of consumers) shares.push({ kind: 'consumer', lane: name, rcpts })
    if (laneless.length) shares.push({ kind: relaying ? 'relay' : 'inbound', rcpts: laneless })
    // last, so relayed recipients that no queue_outbound hook takes can join it
    shares.push({ kind: 'outbound', rcpts: outbound })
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
            plugins.run_hooks('get_mx', this, this.todo.domain, this.todo.lane)
        })
    }
}
logger.add_log_methods(RouteCheck)

// Asked before the client gets 250, so a lane its owner can't route is deferred by the
// sender instead of sitting in our queue until it bounces.
exports.unrouted = async (transaction, rcpts) => {
    const groups = new Map()
    for (const rcpt of rcpts) {
        if (!rcpt.lane) continue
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
