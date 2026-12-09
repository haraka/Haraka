# Routing Lanes

A recipient's lane names the plugin that decides where the message goes for that recipient. Plugins accept recipients one at a time, at RCPT; the lane keeps that plugin's claim on the recipient, so a message whose recipients belong in different places reaches each of them.

There are three kinds of lanes:

- **delivery**: a plugin's own lane. Haraka queues the message for the recipient(s), the plugin's `get_mx` gives the next hop, outbound delivers it
- **discard**, built in: the recipient is accepted and dropped
- **outbound**, built in: Haraka queues the message, outbound delivers via DNS MX lookups

A lane routes only mail that no `queue` hook takes (see [The queue step](#the-queue-step)).

## Lane owners

A plugin owns a lane by registering it:

```js
exports.register = function () {
  this.register_lane()
  this.register_hook('rcpt', 'rcpt')
  this.register_hook('get_mx', 'get_mx')
}
```

When a plugin answers `OK` on its `rcpt` hook, Haraka tags the recipient with that plugin's lane (`rcpt.lane`). A plugin with no lane, such as `rcpt_to.in_host_list`, accepts without setting one. An alias's targets are each checked by the `rcpt` hooks (see [rcpt](Plugins.md#rcpt)), so each gets the lane of the plugin that accepts it.

When it answers `OK`, a plugin may:

- name another lane: `next(OK, { lane: 'discard' })`
- add a key that its `get_mx` later reads as `todo.lane_key`: `next(OK, { key: entry.id })`

Haraka sets the lane from the answer of the plugin that accepts the recipient.

Make the key a token the plugin looks up, never a host or a credential, so a config change reaches mail already queued.

A recipient accepted only because the client is relaying has no lane.

If a plugin names a lane that isn't registered, for example because its owner isn't loaded, Haraka answers 450 and the client tries that recipient again later.

As in any `rcpt` hook, answer `OK` only for a recipient you know. For a lane owner, `OK` promises a route: its `get_mx` is the only one asked where to deliver that recipient.

## Delivery lanes

Unless a `queue` hook takes the message, recipients in a delivery lane go to outbound. Outbound groups them by lane, key and domain, so each queue file holds one lane, and saves the lane and key as `todo.lane` and `todo.lane_key`.

The lane owner's `get_mx` routes only the recipients in its lane:

```js
exports.get_mx = function (next, hmail, domain) {
  next(OK, { exchange: '/run/dovecot/lmtp', using_lmtp: true })
}
```

It asks at two moments:

- **At the end of DATA, before the final reply**, once for each lane, key and domain. If an owner answers anything but `OK`, or no plugin owns the lane, the reply is 451: the client keeps the message and tries again later, so nothing unroutable enters the queue. This early `hmail` has no queue file: only `todo`, `notes` and the log methods.
- **On every delivery attempt from the queue**, so a changed route reaches mail already queued. If the owner answers `CONT`, or its plugin was removed or renamed, outbound defers the delivery and retries it until the owner routes it or the message expires. It doesn't fall back to DNS as it does for recipients without a lane: DNS could find this host, or deliver a domain the owner never meant to accept.

Recipients with no lane, such as those a relaying client sends and the bounces Haraka writes, and those in the `outbound` lane, run the `get_mx` hooks of plugins that own no lane, then DNS.

## Discard

A plugin drops a recipient by naming the `discard` lane as it answers `OK`:

```js
next(OK, { lane: 'discard' })
```

The recipient is accepted and never delivered. Other recipients of the message are delivered as usual.

## Outbound

A plugin sends a recipient to its MX by naming the `outbound` lane as it answers `OK`:

```js
next(OK, { lane: 'outbound' })
```

The recipient is routed like a relayed one: the `get_mx` hooks of plugins that own no lane, then DNS, on each delivery attempt. Haraka doesn't ask for its route at the end of DATA. Unlike a relayed recipient, it reaches outbound from an inbound message too, so name it only for an address the plugin vouches for, such as an alias target the admin configured.

## Content decisions after DATA

A spam or virus check, or a user's spam policy, decides after the message arrives. It moves one recipient to another lane with `transaction.set_lane(rcpt, lane, key)`, from any hook after RCPT through `data_post`:

- `rcpt` is a recipient in `transaction.rcpt_to`
- `lane` is `discard`, `outbound` or a registered lane
- `key` becomes the recipient's `lane_key`. Without one, the key is cleared.

It returns nothing when the recipient moves. It logs and returns the reason, and the recipient keeps its lane and key, when the lane isn't registered, `rcpt` isn't in `transaction.rcpt_to`, or a `queue` hook calls it, as the queue step has read the lanes by then.

A per-user spam policy, listed after `spamassassin`, discards one user's spam and sends another's to the lane of a `quarantine_store` plugin:

```js
const policy = {
  'alice@example.com': ['discard'],
  'bob@example.com': ['quarantine_store', 'spam'],
}

exports.register = function () {
  this.register_hook('data_post', 'spam_policy')
}

exports.spam_policy = function (next, connection) {
  const txn = connection.transaction
  if (!/^yes/i.test(txn.header.get('X-Spam-Flag'))) return next()
  for (const rcpt of txn.rcpt_to) {
    const [lane, key] = policy[rcpt.address] ?? []
    if (lane) txn.set_lane(rcpt, lane, key)
  }
  next()
}
```

Bob's copy reaches outbound in its own queue file, and the `quarantine_store` `get_mx` reads `todo.lane_key` (`spam`). A `queue` hook that takes the message still takes every recipient left after discards.

## The queue step

At the end of DATA, recipients in `discard` are removed from `transaction.rcpt_to`. Then:

- **No recipient is left**: the client gets 250.
- **A `queue` hook takes the message** (`queue_outbound` for a relaying client), such as `qmail-queue`, `smtp_forward` or `quarantine`: it gets every recipient, whatever its lane, and the client gets its reply.
- **A `queue` hook refuses the message**: the client gets its reply.
- **No hook takes it, and the client is relaying or every recipient has a lane**: Haraka asks each lane's owner for a route (see [Delivery lanes](#delivery-lanes)) and queues the message to outbound. If an owner has no route, the client gets 451.
- **No hook takes it, the client isn't relaying, and a recipient has no lane**: the client gets 451, as before lanes.

A lane owner needs no `queue` hook: its recipients reach outbound when no other plugin takes the message.

## Notes it replaces

`queue.wants`, `queue.next_hop` and `notes.discard` pick a destination for a whole message. They still apply to recipients without a lane. [#3706](https://github.com/haraka/Haraka/issues/3706) plans their retirement once plugins move to lanes.
