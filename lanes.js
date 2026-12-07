'use strict'
// Routing lanes: the plugin that delivers each recipient. See docs/Routing-Lanes.md.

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
