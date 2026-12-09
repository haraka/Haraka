// Routing lanes: the plugin that decides where each recipient goes. See docs/Routing-Lanes.md.

import { OK } from '@haraka/constants'
import Notes from '@haraka/notes'

import logger from './logger.js'
import plugins from './plugins.js'

function lane(name) {
  return name ? plugins.registered_lanes[name] : undefined
}

export const owned_by = (name) => (plugin) => plugin === name

export const routed_by_dns = (name) => !name || name === 'outbound'

// A lane owner's get_mx runs only for its own lane.
export const owns_no_lane = (plugin) => !plugins.registered_lanes[plugin]

const unavailable = (name) => (lane(name) ? undefined : `lane ${name} is not available`)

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
  const reason = unavailable(name)
  if (reason) return reason
  rcpt.lane = name
  if (key !== undefined) rcpt.lane_key = key
}

// A content decision after DATA moves a recipient RCPT already put in a lane. A refused
// move leaves the recipient where it was.
export const move = (rcpt, name, key) => {
  const reason = unavailable(name)
  if (reason) return reason
  rcpt.lane = name
  if (key === undefined) delete rcpt.lane_key
  else rcpt.lane_key = key
}

export const drop_discarded = (transaction) => {
  const discarded = transaction.rcpt_to.filter((r) => r.lane === 'discard')
  if (discarded.length) transaction.rcpt_to = transaction.rcpt_to.filter((r) => r.lane !== 'discard')
  return discarded
}

// Inbound mail that no queue hook takes goes to outbound only when a lane routes every
// recipient: DNS would route a local recipient without one back to this host.
export const every_laned = (rcpts) => !!rcpts?.length && rcpts.every((r) => r.lane)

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
// sender instead of sitting in our queue until it bounces. An owner's DENY is deferred too:
// a 550 would refuse the message's other recipients, and a bounce to a forged sender is
// backscatter. On retry the owner refuses that recipient at RCPT.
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
    if (retval !== OK) return `Lane ${name} has no route for ${host}`
  }
}
