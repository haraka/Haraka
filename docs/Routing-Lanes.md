# Routing Lanes

A recipient's lane names the plugin that decides where the message goes for that recipient. Plugins accept recipients one at a time, at RCPT; the lane keeps that plugin's claim on the recipient, so a message whose recipients belong in different places reaches each of them.

There are several kinds of lanes:

- **delivery** (the default): Haraka queues the message for the recipient(s), the plugin's `get_mx` gives the next hop, outbound delivers it
- **exclusive**: the plugin delivers the message once for all recipients, during the SMTP session. If the message has another lane too, Haraka queues it like a delivery lane
- **discard**, built in: the recipient is accepted and dropped
- **outbound**, built in: Haraka queues the message, outbound delivers via DNS MX lookups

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

Recipients in a delivery lane go to outbound. Outbound groups them by lane, key and domain, so each queue file holds one lane, and saves the lane and key as `todo.lane` and `todo.lane_key`.

The lane owner's `get_mx` routes only the recipients in its lane:

```js
exports.get_mx = function (next, hmail, domain) {
  next(OK, { exchange: '/run/dovecot/lmtp', using_lmtp: true })
}
```

It asks at two moments:

- **At the end of DATA, before the final reply**, once for each lane, key and domain. If an owner answers `DENY`, the message is queued anyway and delivery bounces that lane's recipients, so the message's other recipients still get it. If it answers anything else but `OK`, or no plugin owns the lane, the reply is 451: the client keeps the message and tries again later, so nothing unroutable enters the queue. This early `hmail` has no queue file: only `todo`, `notes` and the log methods.
- **On every delivery attempt from the queue**, so a changed route reaches mail already queued. If the owner answers `CONT`, or its plugin was removed or renamed, outbound defers the delivery and retries it until the owner routes it or the message expires. It doesn't fall back to DNS as it does for recipients without a lane: DNS could find this host, or deliver a domain the owner never meant to accept.

Recipients with no lane, such as those a relaying client sends and the bounces Haraka writes, and those in the `outbound` lane, run the `get_mx` hooks of plugins that own no lane, then DNS.

## Exclusive lanes

```js
this.register_lane({ exclusive: true })
```

An exclusive lane suits a plugin that forwards the message during the SMTP session, whose result becomes the final reply to the message. Since SMTP gives a message one final reply, the owner takes the whole message: every recipient except those in `discard`, including recipients without a lane. At the end of DATA, Haraka runs the `queue` hooks (`queue_outbound` for a relaying client) of the owner and of plugins that own no lane, in config order, so checks such as `karma` and signers such as `dkim` see the message. A plugin that takes messages, such as `qmail-queue`, takes this one too if it's listed before the owner. When the owner has no `queue_outbound` hook, or it answers `CONT`, a relaying client's message goes to outbound, as other relayed mail does.

When the message also has recipients in another lane, such as an alias whose targets land in both, the owner can't give the final reply for them. Haraka then queues the exclusive lane's recipients to outbound, and the owner's `get_mx` routes them. So an exclusive lane's owner registers a `get_mx` too.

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

## Queue hooks

A lane owner's `queue` and `queue_outbound` hooks run only for its own exclusive lane, so the owner of a delivery lane needs none. Plugins that own no lane, such as `qmail-queue`, `quarantine` or a RabbitMQ queue, take recipients that have no lane, as they always have, and also see an exclusive lane's message.

Recipients that go to outbound run no `queue` hooks. A plugin that checks every message belongs in `data_post`, and one that changes it before delivery in `pre_send_trans_email`, which outbound runs for every message it queues. `dkim` signs there.

## The queue step

At the end of DATA, Haraka asks the owner of each lane bound for outbound for a route (see [Delivery lanes](#delivery-lanes)), so nothing is queued unless every lane can be delivered. Then it splits the recipients into shares and handles them in turn:

1. recipients in `discard` are dropped
2. an exclusive lane that is the message's only lane takes every other recipient
3. delivery lanes, the `outbound` lane and an exclusive lane that shares the message go to outbound
4. recipients without a lane run the `queue` hooks (inbound) or `queue_outbound` hooks (relaying) of plugins that own no lane. A relayed recipient that none of them takes goes to outbound.

When no recipient has a lane, only step 4 runs, as before lanes.

`transaction.rcpt_to` holds each share's recipients while its hooks run, and every recipient afterwards.

Until a share has taken the message, a share that fails gives the client its reply and the shares after it are not tried, so the client can send the message again. Once a share has taken it, sending it again would deliver it twice. So the client gets 250, and the recipients of a share that fails later bounce to the sender.

## Notes it replaces

`queue.wants`, `queue.next_hop` and `notes.discard` pick a destination for a whole message. They still apply to recipients without a lane. [#3706](https://github.com/haraka/Haraka/issues/3706) plans their retirement once plugins move to lanes.
