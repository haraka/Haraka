# Routing lanes

Haraka v4's recipient lanes follow Haraka v3's [haraka/Haraka#3709](https://github.com/haraka/Haraka/pull/3709)
(its Routing-Lanes.md, head `79fed56`, still open), so a v3 plugin written for it runs unchanged. This page is that
document for v4, with the native API beside v3's and the places v4 differs.

A recipient's lane names the plugin that decides where the message goes for that recipient. Plugins accept recipients
one at a time, at RCPT; the lane keeps that plugin's claim on the recipient, so a message whose recipients belong in
different places reaches each of them.

There are three kinds of lanes:

- **delivery**: a plugin's own lane. Haraka queues the message for the recipient(s), the plugin's `get_mx` gives the
  next hop, outbound delivers it
- **discard**, built in: the recipient is accepted and dropped
- **outbound**, built in: Haraka queues the message, outbound delivers via DNS MX lookups

A lane routes only mail that no `queue` hook takes (see [The queue step](#the-queue-step)).

## Lane owners

A plugin owns the lane named after it:

```js
// v3 plugin
exports.register = function () {
  this.register_lane()
  this.register_hook('rcpt', 'rcpt')
  this.register_hook('get_mx', 'get_mx')
}
```

```ts
// native plugin
export default definePlugin({ name: 'dovecot', lane: {}, hooks: { rcpt, get_mx } })
```

A plugin named `discard` or `outbound` can't own a lane: the server does not boot.

When a plugin answers `OK` on its `rcpt` hook, Haraka tags the recipient with that plugin's lane: `rcpt.lane` and
`rcpt.lane_key` on the v3 `Address`, `lane` and `laneKey` on the native `Recipient`. A plugin with no lane, such as
`rcpt_to.in_host_list`, accepts without setting one. An alias's targets (`next(OK, [Address, ...])`, natively
`{ action: 'accept', targets }`) are each checked by the `rcpt` hooks, so each gets the lane of the plugin that accepts
it; `connection.ini [max] rcpt_targets` (5) bounds how many one recipient may expand to.

When it answers `OK`, a plugin may:

- name another lane: `next(OK, { lane: 'discard' })`, natively `{ action: 'accept', lane: 'discard' }`
- add a key that its `get_mx` later reads as `todo.lane_key` (natively `ctx.delivery.item.destination.laneKey`):
  `next(OK, { key: entry.id })`, natively `{ action: 'accept', key: entry.id }`

Haraka sets the lane from the answer of the plugin that accepts the recipient. A key from a plugin that names no lane
and owns none is ignored, with a warning.

Make the key a token the plugin looks up, never a host or a credential, so a config change reaches mail already queued.
v4 keeps a key as text: an object key from a v3 plugin reaches `get_mx` as its JSON.

A recipient accepted only because the client is relaying has no lane.

If a plugin names a lane that isn't registered, for example because its owner isn't loaded, Haraka answers 450 and the
client tries that recipient again later. The reply names no lane.

As in any `rcpt` hook, answer `OK` only for a recipient you know. For a lane owner, `OK` promises a route: its `get_mx`
is the only one asked where to deliver that recipient.

## Moving a recipient after RCPT

A plugin that decides later, such as a content check in `data_post`, moves an accepted recipient to another lane:

```js
// v3 plugin
const why = transaction.set_lane(rcpt, 'discard') // or set_lane(rcpt, 'dovecot', key)
```

```ts
// native plugin
const why = ctx.txn.envelope.setLane(index, 'discard') // or setLane(index, 'dovecot', key)
```

The lane is checked as a `rcpt` accept's is: it must be `discard`, `outbound` or a registered lane. Without a key, the
recipient has none. The call works from the end of RCPT through `data_post`; from the queue step on it is refused,
since discards are dropped before the `queue` hooks run. A refused move returns the reason (`lane x is not available`,
`<a@b> is not a recipient of this transaction`, `the queue step has begun`), logs it, and leaves the recipient's lane
and key as they were; it doesn't throw. `rcpt` is the `Address` in `transaction.rcpt_to`; natively `index` is its
place in `txn.rcpts`, and an index with no recipient throws a `RangeError`, as the other envelope edits do.

## Delivery lanes

Unless a `queue` hook takes the message, recipients in a delivery lane go to outbound. Outbound queues one item per lane, key and domain, and stores the lane and
key on the item (`destination.lane`, `destination.laneKey`; a v3 hook sees `todo.lane` and `todo.lane_key`), never the
hop.

The lane owner's `get_mx` routes only the recipients in its lane:

```js
exports.get_mx = function (next, hmail, domain) {
  next(OK, { exchange: '127.0.0.1', port: 24, using_lmtp: true })
}
```

It asks at two moments:

- **At the end of DATA, before the final reply**, once for each lane, key and domain. If an owner answers anything but
  a route, or no plugin owns the lane, the reply is 451: the client keeps the message and tries again later, so nothing
  unroutable enters the queue. This early attempt has no queue item behind it: a v3 hook gets `todo`, `notes` and the
  log methods; a native hook gets `ctx.delivery.item` with the message's envelope and notes.
- **On every delivery attempt from the queue**, so a changed route reaches mail already queued. If the owner gives no
  route, or its plugin was removed or renamed, outbound defers the delivery and retries it until the owner routes it or
  the message expires. It doesn't fall back to DNS as it does for recipients without a lane: DNS could find this host,
  or deliver a domain the owner never meant to accept. Neither the `outbound.ini [relay]` smarthost applies.

Recipients with no lane, such as those a relaying client sends and the bounces Haraka writes, and those in the
`outbound` lane, run the `get_mx` hooks of plugins that own no lane, then the smarthost or DNS. v4's `route` hook still
runs on every attempt, for every item.

## Discard

A plugin drops a recipient by naming the `discard` lane as it answers `OK`. The recipient is accepted and never
delivered. Other recipients of the message are delivered as usual.

## Outbound

A plugin sends a recipient to its MX by naming the `outbound` lane as it answers `OK`. The recipient is routed like a
relayed one: the `get_mx` hooks of plugins that own no lane, then the smarthost or DNS, on each delivery attempt.
Haraka doesn't ask for its route at the end of DATA. Unlike a relayed recipient, it reaches outbound from an inbound
message too, so name it only for an address the plugin vouches for, such as an alias target the admin configured.

## The queue step

At the end of DATA, recipients in `discard` are removed from `transaction.rcpt_to` (natively `txn.rcpts`). Then:

- **No recipient is left**: the client gets 250.
- **A `queue` hook takes the message** (`queue_outbound` for a relaying client), such as `queue/lmtp`,
  `queue/smtp_forward`, `qmail-queue` or `quarantine`: it gets every recipient, whatever its lane, and the client gets
  its reply. The hooks run in config order, a lane owner's too.
- **A `queue` hook refuses the message**: the client gets its reply.
- **No hook takes it**: Haraka asks each lane's owner for a route (see [Delivery lanes](#delivery-lanes)); if an owner
  has no route, the client gets 451. Then v4's default queue takes the message: laned and relayed recipients go to
  outbound, the others to the `deliver` service for local domains. Where v3 answers 451 for an inbound message with a
  recipient without a lane, because DNS would route it back to this host, v4 queues that recipient as it did before
  lanes.

A lane owner needs no `queue` hook: its recipients reach outbound when no other plugin takes the message. A message
with a laned recipient runs `pre_send_trans_email` before it is queued, as relayed mail does; `dkim` signs there.

## Notes it replaces

`queue.wants`, `queue.next_hop` and `notes.discard` pick a destination for a whole message. They still apply to
recipients without a lane, as notes on the whole message. [#3706](https://github.com/haraka/Haraka/issues/3706) plans
their retirement once plugins move to lanes.
