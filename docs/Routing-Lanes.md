# Routing Lanes

A lane is the plugin that delivers a recipient. Plugins decide routing one recipient at a time, at RCPT; lanes keep that decision on the recipient, so a message whose recipients belong in different places reaches each of them.

## Lane owners

A plugin owns a lane by registering it:

```js
exports.register = function () {
  this.register_lane()
  this.register_hook('rcpt', 'rcpt')
  this.register_hook('get_mx', 'get_mx')
}
```

When a lane owner answers `OK` in its `rcpt` hook, Haraka puts the recipient in that plugin's lane (`rcpt.lane`, named after the plugin). A plugin that owns no lane, such as `rcpt_to.in_host_list`, accepts without setting one.

As it answers `OK`, and only then, a plugin may:

- name another lane: `rcpt.lane = 'discard'`
- add a key that only its own `get_mx` reads: `rcpt.lane_key = entry.id`

The key is saved in the queue file. Make it a token the owner looks up, never a host or a credential, so a config change reaches mail already queued.

A recipient accepted only because the client is relaying has no lane.

If a plugin names a lane that isn't registered, for example because its owner isn't loaded, Haraka answers 450 and the client tries that recipient again later.

As in any `rcpt` hook, answer `OK` only for a recipient you know. For a lane owner, `OK` also promises a route: its `get_mx` is the only one asked where to deliver that recipient.

## Delivery lanes

Laned recipients that aren't in a consumer lane go to outbound, whether or not the client is relaying. Outbound groups them by lane, key and domain, so each queue file holds one lane, and saves the lane and key as `todo.lane` and `todo.lane_key`.

For a laned recipient, Haraka runs only the lane owner's `get_mx` hooks:

```js
exports.get_mx = function (next, hmail, domain) {
  if (hmail.todo.lane !== this.name) return next()
  next(OK, { exchange: '/run/dovecot/lmtp', using_lmtp: true })
}
```

It asks at two moments:

- **Before it replies to DATA**, once for each lane, key and domain. If the owner answers anything but `OK`, or no plugin owns the lane, the client gets 450 and keeps the message, so nothing unroutable enters the queue. This early `hmail` has no queue file: only `todo`, `notes` and the log methods.
- **On every delivery attempt from the queue**, so a changed route reaches mail already queued. If the owner answers `CONT`, or its plugin was removed or renamed, outbound defers the delivery and retries it until the owner routes it or the message expires. It doesn't fall back to DNS as it does for recipients without a lane: DNS could find this host, or deliver a domain the owner never meant to accept.

Recipients with no lane, including alias targets added at DATA and the bounces Haraka writes, run every `get_mx` hook as before, then DNS.

## Consumer lanes

A consumer delivers the message itself, during the SMTP session:

```js
this.register_lane({ consumer: true })
```

At queue time, Haraka runs the consumer's `queue` hook (`queue_outbound` for a relaying client) with only that plugin's hooks, and with `transaction.rcpt_to` holding only the consumer's recipients. The same list is passed as the hook's third argument.

The hook also runs, without that argument, for recipients that have no lane, like any other queue hook. A consumer that should take only its own recipients declines there:

```js
exports.hook_queue = function (next, connection, lane_rcpts) {
  if (!lane_rcpts) return next()
  // deliver connection.transaction.rcpt_to
}
```

A consumer that keeps taking those recipients, such as `qmail-queue` on a site that hands it all mail, leaves the check out.

`discard` is a consumer lane built into Haraka: its recipients are accepted and dropped.

### Exclusive consumers

```js
this.register_lane({ consumer: true, exclusive: true })
```

An exclusive consumer, such as a plugin that forwards in the session, takes the whole message, since SMTP has one reply to DATA. It receives every recipient, including those without a lane. If a recipient would add a second lane to such a message, Haraka answers 450 "Split transaction, retry soon", and the client sends that recipient again in a new transaction.

## The queue step

When no recipient has a lane, the `queue` or `queue_outbound` hooks run as before.

Otherwise, Haraka splits the recipients into shares and handles them in turn:

1. each consumer lane runs its owner's queue hook
2. recipients without a lane run the `queue` hooks (inbound) or `queue_outbound` hooks (relaying). A relayed recipient that no `queue_outbound` hook takes joins the outbound share.
3. delivery lanes go to outbound, once each lane owner has given a route

`transaction.rcpt_to` holds each share's recipients while its hooks run, and every recipient afterwards. The client gets 250 when every share succeeds. Otherwise it gets the reply of the first share that failed, and the shares after it are not tried. A share that succeeded before a later one failed is not undone, so a client that retries may deliver it twice.

## Notes it replaces

`queue.wants`, `queue.next_hop` and `notes.discard` pick a destination for a whole message. They still apply to recipients without a lane. [#3706](https://github.com/haraka/Haraka/issues/3706) plans their retirement once plugins move to lanes.
