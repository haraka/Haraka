// Routing lanes: the plugin that decides where each recipient goes. See docs/Routing-Lanes.md.

import { CONT, DENY, OK } from '@haraka/constants'
import Notes from '@haraka/notes'

import logger from './logger.js'
import plugins from './plugins.js'

function lane(name) {
  return name ? plugins.registered_lanes[name] : undefined
}

export const owned_by = (name) => (plugin) => plugin === name

export const routed_by_dns = (name) => !name || name === 'outbound'

// A lane owner's get_mx and queue hooks run only for its own lane.
export const owns_no_lane = (plugin) => !plugins.registered_lanes[plugin]

function forget(rcpt) {
  delete rcpt.lane
  delete rcpt.lane_key
}

export const choice_in = (msg) => {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return
  if ('lane' in msg || 'key' in msg) return msg
}

// Returns a reason to defer the recipient, or nothing once its lane is set.
// Only the accepting plugin's answer counts: a lane left on the recipient by another is cleared.
export const assign = (rcpt, accepted_by, { lane: named, key } = {}) => {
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
}

export const shares = (transaction, relaying) => {
  const { rcpt_to } = transaction
  if (!rcpt_to.some((r) => r.lane)) return

  const discard = rcpt_to.filter((r) => r.lane === 'discard')
  const kept = rcpt_to.filter((r) => r.lane !== 'discard')
  const shares = [{ kind: 'discard', rcpts: discard }]

  // SMTP gives a message one final reply, so an exclusive lane delivers in the session only
  // when the message has no other lane. Sharing one, it is queued like a delivery lane.
  const named = new Set(kept.map((r) => r.lane).filter(Boolean))
  const [only] = named
  if (named.size === 1 && lane(only)?.exclusive) {
    shares.push({ kind: 'exclusive', lane: only, rcpts: kept })
    return shares
  }

  shares.push({ kind: relaying ? 'relay' : 'inbound', rcpts: kept.filter((r) => !r.lane) })
  // last, so relayed recipients that no queue_outbound hook takes can join it
  shares.push({ kind: 'outbound', rcpts: kept.filter((r) => r.lane) })
  return shares
}

// outbound groups recipients by lane, key and domain, so a queue file has one lane
export const delivery_key = (rcpt) => JSON.stringify([rcpt.lane ?? null, rcpt.lane_key ?? null, rcpt.host])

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
      plugins.run_hooks('get_mx', this, this.todo.domain, owned_by(this.todo.lane))
    })
  }
}
logger.add_log_methods(RouteCheck)

// Asked before the client gets 250, so a lane its owner can't route is deferred by the
// sender instead of sitting in our queue until it bounces. An owner's DENY, which would
// bounce at delivery, refuses the message now. CONT replies 451, a local error; DENYSOFT
// would answer 450, which RFC 5321 keeps for policy.
export const unrouted = async (transaction, rcpts) => {
  const groups = new Map()
  for (const rcpt of rcpts) {
    if (routed_by_dns(rcpt.lane)) continue
    const key = delivery_key(rcpt)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(rcpt)
  }

  for (const group of groups.values()) {
    const { lane: name, host } = group[0]
    if (!lane(name)?.owner) return { retval: CONT, msg: `No plugin owns lane ${name}` }
    const retval = await new RouteCheck(transaction, group).run()
    if (retval === OK) continue
    const msg = `Lane ${name} has no route for ${host}`
    return { retval: retval === DENY ? DENY : CONT, msg }
  }
}
