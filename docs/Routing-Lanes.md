# Routing Lanes

A recipient's lane names the plugin that decides where the message goes for that recipient. Plugins accept recipients one at a time, at RCPT; the lane keeps that plugin's claim on the recipient, so a message whose recipients belong in different places reaches each of them.

There are four kinds:

- a **delivery lane** (the default): Haraka queues the message for the recipient(s), the plugin's `get_mx` gives the next hop, and outbound delivers it
- an **exclusive lane**: the plugin delivers the message once for all recipients; Haraka does not queue
- **discard**, built in: the recipient is accepted and dropped
- **outbound**, built in: Haraka queues the message for the recipient(s), and outbound delivers it to the MX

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

- name another lane: `rcpt.lane = 'discard'`
- add a key that its `get_mx` later reads: `rcpt.lane_key = entry.id`

Make the key a token the plugin looks up, never a host or a credential, so a config change reaches mail already queued.

A recipient accepted only because the client is relaying has no lane.

If a plugin names a lane that isn't registered, for example because its owner isn't loaded, Haraka answers 450 and the client tries that recipient again later.

As in any `rcpt` hook, answer `OK` only for a recipient you know. For a lane owner, `OK` promises a route: its `get_mx` is the only one asked where to deliver that recipient.

## Delivery lanes

Recipients in a delivery lane go to outbound. Outbound groups them by lane, key and domain, so each queue file holds one lane, and saves the lane and key as `todo.lane` and `todo.lane_key`.

For a laned recipient, Haraka runs only the lane owner's `get_mx` hooks:

```js
exports.get_mx = function (next, hmail, domain) {
  if (hmail.todo.lane !== this.name) return next()
  next(OK, { exchange: '/run/dovecot/lmtp', using_lmtp: true })
}
```

The first line matters: the owner's `get_mx` also runs, with every other `get_mx` hook, for recipients that have no lane. Without it, the owner would send mail for any domain to its own hop.

It asks at two moments:

- **At the end of DATA, before the final reply**, once for each lane, key and domain. If any owner answers anything but `OK`, the reply is 451 for the whole message: the client keeps it and tries again later, so nothing unroutable enters the queue. This early `hmail` has no queue file: only `todo`, `notes` and the log methods.
- **On every delivery attempt from the queue**, so a changed route reaches mail already queued. If the owner answers `CONT`, or its plugin was removed or renamed, outbound defers the delivery and retries it until the owner routes it or the message expires. It doesn't fall back to DNS as it does for recipients without a lane: DNS could find this host, or deliver a domain the owner never meant to accept.

Recipients with no lane, such as those a relaying client sends and the bounces Haraka writes, and those in the `outbound` lane, run every `get_mx` hook as before, then DNS.

## Exclusive lanes

```js
this.register_lane({ exclusive: true })
```

An exclusive lane suits a plugin that forwards the message during the SMTP session, whose result becomes the final reply to the message. Since SMTP gives a message one final reply, the owner takes the whole message: every recipient except those in `discard`, including recipients without a lane. If a recipient would add another lane to such a message, Haraka answers 450 "Split transaction, retry soon", and the client sends that recipient again in a new transaction.

At the end of DATA, Haraka runs only the owner's `queue` hooks (`queue_outbound` for a relaying client).

## Discard

A plugin drops a recipient by naming the `discard` lane as it answers `OK`:

```js
rcpt.lane = 'discard'
next(OK)
```

The recipient is accepted and never delivered. Other recipients of the message are delivered as usual, even in an exclusive lane.

## Outbound

A plugin sends a recipient to its MX by naming the `outbound` lane as it answers `OK`:

```js
rcpt.lane = 'outbound'
next(OK)
```

The recipient is routed like a relayed one: every `get_mx` hook, then DNS, on each delivery attempt. Haraka doesn't ask for its route at the end of DATA. Unlike a relayed recipient, it reaches outbound from an inbound message too, so name it only for an address the plugin vouches for, such as an alias target the admin configured.

## Queue hooks

A lane owner's `queue` and `queue_outbound` hooks run only for its own exclusive lane, so the owner of a delivery lane needs none. Plugins that own no lane, such as `qmail-queue`, `quarantine` or a RabbitMQ queue, take recipients that have no lane, as they always have.

## The queue step

At the end of DATA, Haraka splits the recipients into shares and handles them in turn:

1. recipients in `discard` are dropped
2. an exclusive lane takes every other recipient, and that's the end of it
3. recipients without a lane run the `queue` hooks (inbound) or `queue_outbound` hooks (relaying) of plugins that own no lane. A relayed recipient that none of them takes joins the outbound share.
4. delivery lanes and the `outbound` lane go to outbound, once each lane owner has given a route

When no recipient has a lane, only step 3 runs, as before lanes.

`transaction.rcpt_to` holds each share's recipients while its hooks run, and every recipient afterwards. The client gets 250 when every share succeeds. Otherwise it gets the reply of the first share that failed, and the shares after it are not tried. A share that succeeded before a later one failed is not undone, so a client that retries may deliver it twice.

## Notes it replaces

`queue.wants`, `queue.next_hop` and `notes.discard` pick a destination for a whole message. They still apply to recipients without a lane. [#3706](https://github.com/haraka/Haraka/issues/3706) plans their retirement once plugins move to lanes.
