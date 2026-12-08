// Routing lanes: the plugin that decides where each recipient goes. See docs/Routing-Lanes.md.

import { DENY, OK } from '@haraka/constants'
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

// In the session, an exclusive lane's message runs the hooks of plugins that own no lane
// too, so checks (karma) and signers (dkim) see it, as they did before lanes.
export const owner_or_no_lane = (name) => (plugin) => plugin === name || owns_no_lane(plugin)

// Not registered, so no plugin can name it: core puts the recipients of a share that failed
// after another share took the message here, and outbound bounces them with the reason.
const BOUNCE = 'bounce'
export const to_bounce = (rcpts, reason) => {
  for (const rcpt of rcpts) {
    rcpt.lane = BOUNCE
    rcpt.lane_key = reason
  }
}
export const is_bounce = (name) => name === BOUNCE

function forget(rcpt) {
  delete rcpt.lane
  delete rcpt.lane_key
}

export const choice_in = (msg) => {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return
  if ('lane' in msg || 'key' in msg) return msg
}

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

  // Outbound first: if its queue write fails, nothing is taken yet and the client can retry.
  // A hook share that fails after it bounces its recipients through outbound.
  shares.push({ kind: 'outbound', rcpts: kept.filter((r) => r.lane) })
  shares.push({ kind: relaying ? 'relay' : 'inbound', rcpts: kept.filter((r) => !r.lane) })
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
// sender instead of sitting in our queue until it bounces. An owner's DENY is routed: the
// message is queued and only that lane's recipients bounce at delivery, as refusing the
// message would refuse its other recipients too.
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
    if (!lane(name)?.owner) return `No plugin owns lane ${name}`
    const retval = await new RouteCheck(transaction, group).run()
    if (retval !== OK && retval !== DENY) return `Lane ${name} has no route for ${host}`
  }
}
