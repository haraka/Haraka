# Plugins

Most aspects of receiving an email in Haraka are controlled by plugins. Mail cannot even be received unless at least a 'rcpt' and 'queue' plugin are enabled.

Recipient (_rcpt_) plugins determine if a particular recipient is allowed to be relayed or received for. A _queue_ plugin queues the message somewhere - normally to disk or to an another SMTP server.

## Plugin Lists

Get a list of installed plugins by running `haraka -l`. To include locally installed plugins, add the `-c /path/to/config` option.

The [top-level Plugins.md](../Plugins.md) is the registry of known plugins — both core and community.

Display the help text for a plugin by running:

`haraka -h <name> -c /path/to/config`

# Writing Haraka Plugins

## Overview

## Anatomy of a Plugin

Plugins in Haraka are ES modules: a JS file in the `plugins` directory, or an npm package in the node_modules directory. Each exported function becomes a method of the plugin. See "Plugins as Modules" below.

Plugins can be installed in the Haraka global directory (default: /$os/$specific/lib/node_modules/Haraka) or in the Haraka install directory (whatever you chose when you typed `haraka -i`. Example: `haraka -i /etc/haraka`

To enable a plugin, add its name to `config/plugins`. For npm packaged plugins, the name does not include the `haraka-plugin` prefix.

### Register

Register is the only plugin function that is syncronous and receives no arguments. Its primary purpose is enabling your plugin to register SMTP hooks. It is also used for syncronous initialization tasks such as [loading a config file](https://github.com/haraka/haraka-config). For heavier initialization tasks such as establishing database connections, look to `init_master` and `init_child` instead.

### Register a Hook

There are two ways for plugins to register hooks. Both examples register a function on the _rcpt_ hook:

1. The `register_hook` function in register():

```js
export function register() {
  this.register_hook('rcpt', 'my_rcpt_validate')
}

export function my_rcpt_validate(next, connection, params) {
  // do processing
  next()
}
```

2. The hook\_[$name] syntax:

```js
export function hook_rcpt(next, connection, params) {
  // do processing
  next()
}
```

The register_hook function within `register()` offers a few advantages:

1. register a hook multiple times (see below)
2. a unique function name in stack traces
3. [a better function name](https://google.com/search?q=programming%20good%20function%20names)
4. hooks can be registered conditionally (ie, based on a config setting)

### Register a Hook Multiple Times

To register the same hook more than once, call `register_hook()` multiple times with the same hook name:

```js
export function register() {
  this.register_hook('queue', 'try_queue_my_way')
  this.register_hook('queue', 'try_queue_highway')
}
```

When `try_queue_my_way()` calls `next()`, the next function registered on hook _queue_ will be called, in this case, `try_queue_highway()`.

#### Determine hook name

When a single function runs on multiple hooks, the function can check the
_hook_ property of the _connection_ or _hmail_ argument to determine which hook it is running on:

```js
export function register() {
  this.register_hook('rcpt', 'my_rcpt')
  this.register_hook('rcpt_ok', 'my_rcpt')
}

export function my_rcpt(next, connection, params) {
  const hook_name = connection.hook // rcpt or rcpt_ok
  // email address is in params[0]
  // do processing
}
```

### Next()

After registering a hook, functions are called with that hooks arguments (see **Available Hooks** below. The first argument is a callback function, conventionally named `next`. When the function is completed, it calls `next()` and the connection continues. Failing to call `next()` will result in the connection hanging until that plugin's timer expires.

`next([code, msg])` accepts two optional parameters:

1. `code` is one of the listed return codes.
2. `msg` is a string to send to the client in case of a failure. Use an array to send a multi-line message. `msg` should NOT contain the code number - that is handled by Haraka.

#### Next() Return Codes

These constants are in your plugin when it is loaded, you do not
need to define them:

- CONT

  Continue and let other plugins handle this particular hook. This is the
  default. These are identical: `next()` and `next(CONT)`;

- DENY - Reject with a 5xx error.

- DENYSOFT - Reject with a 4xx error.

- DENYDISCONNECT - Reject with a 5xx error and immediately disconnect.

- DENYSOFTDISCONNECT - Reject with a 421 error and immediately disconnect.

- DISCONNECT - Immediately disconnect

- OK

  Required by `rcpt` plugins to accept a recipient and `queue` plugins when the queue was successful.

  After a plugin calls `next(OK)`, no further plugins on that hook will run.

  Exceptions to next(OK):

  - connect_init, reset_transaction and disconnect hooks are **always called**.

  - On the deny hook, `next(OK)` overrides the default CONT.

- HOOK_NEXT

  HOOK_NEXT is only available on the `unrecognized_command` hook. It instructs Haraka to run a different plugin hook. The `msg` argument must be set to the name of the hook to be run. Ex: `next(HOOK_NEXT, 'rcpt_ok');`

#### When Haraka Stops Waiting

Haraka stops waiting for `next()` when the plugin's timeout expires, when the client disconnects, when the transaction is reset, and when the plugin throws. (An `async` function must catch its own errors: Haraka doesn't see its rejected promise.) A plugin that does slow work can find out:

- `next.signal` is an [AbortSignal](https://nodejs.org/api/globals.html#class-abortsignal) that aborts when Haraka stops waiting. It does not abort after the plugin calls `next()`.
- `next.deadline` is when the hook will time out, in milliseconds since the epoch. It is undefined when the plugin has no timeout.

```js
export async function hook_mail(next, connection, params) {
  const { signal } = next
  try {
    const res = await fetch(`https://example.com/check/${connection.remote.ip}`, { signal })
    next(res.ok ? undefined : DENYSOFT)
  } catch (err) {
    if (signal.aborted) return // too late to answer
    connection.logerror(this, err.message)
    next()
  }
}
```

A plugin that calls `connection.respond()` itself must check `next.signal.aborted` first: after a timeout, the client already has its reply. A function that wraps `next` does not carry these properties, so read them before wrapping it.

## Available Hooks

These are the hook and their parameters (next excluded):

- init_master - called when the main (master) process is started
- init_child - in cluster, called when a child process is started
- init_http - called when Haraka is started.
- init_wss - called after init_http
- connect_init - used to init data structures, called for *every* connection
- lookup_rdns - called to look up the rDNS - return the rDNS via `next(OK, rdns)`
- connect - called after we got rDNS
- capabilities - called to get the ESMTP capabilities (such as STARTTLS)
- unrecognized_command - called when the remote end sends a command we don't recognise
- disconnect - called upon disconnect
- helo (hostname)
- ehlo (hostname)
- quit
- vrfy (string)
- noop
- rset
- mail ([from, esmtp\_params])
- rcpt ([to, esmtp\_params])
- rcpt_ok (to)
- data - called at the DATA command
- data_post - called at the end-of-data marker
- max_data_exceeded - called when the message exceeds connection.max.bytes
- queue - called to queue the mail
- queue_outbound - called to queue the mail when connection.relaying is set
- queue_ok - called when a mail has been queued successfully
- reset_transaction - called before the transaction is reset (via RSET, EHLO/HELO, or when it ends)
- deny - called when a plugin returns DENY, DENYSOFT or DENYDISCONNECT
- route (hmail, route) - called by outbound to choose where the mail goes
- get_mx (hmail, domain) - called by outbound to resolve the MX record
- deferred (hmail, params) - called when an outbound message is deferred
- bounce (hmail, err) - called when an outbound message bounces
- delivered (hmail, [host, ip, response, delay, port, mode, ok_recips, secured, authenticated]) - called when outbound mail is delivered
- send_email (hmail) - called when outbound is about to be sent
- pre_send_trans_email (fake_connection) - called just before an email is queued to disk with a faked connection object
- log (logger, log_item) - called for every log message; log plugins (e.g. haraka-plugin-syslog) use this hook to ship logs elsewhere

### rcpt

The _rcpt_ hook is slightly special.

When **connection.relaying == false** (the default, to avoid being an open relay), a rcpt plugin MUST return `next(OK)` or the sender will receive the error message "I cannot deliver for that user". The default _rcpt_ plugin is **rcpt_to.in_host_list**, which lists the domains for which to accept email.

After a _rcpt_ plugin calls `next(OK)`, the _rcpt_ok_ hook is run.

If a plugin prior to the _rcpt_ hook sets **connection.relaying = true**, then it is not necessary for a rcpt plugin to call `next(OK)`.

A plugin that expands a recipient, such as an alias or a list, answers `OK` with the targets, an array of `Address`:

```js
import { Address } from '@haraka/email-address'

export function hook_rcpt(next, connection, [rcpt]) {
  const targets = lookup(rcpt)
  if (!targets) return next()
  next(OK, targets.map((t) => new Address(t)))
}
```

Haraka then runs every _rcpt_ hook for each target, as if the client had sent it, and a target that expands is expanded in its place. Duplicate recipients are discarded. A target that is the recipient itself (keep a copy and forward) is checked by every other _rcpt_ plugin. A recipient that expands to more than `max.rcpt_targets` (5) targets, counting nested aliases, gets 451. Expansion is meant for aliases and taps. The client gets 250 only if every target is accepted, and `transaction.rcpt_to` then holds the targets instead of the recipient the client sent. Otherwise every target is removed, and the client gets the reply for the first target that wasn't accepted, which names the recipient the client sent. The _rcpt_ok_ hook runs once, for the recipient the client sent.

### connect_init

The `connect_init` hook is unique in that all return codes are ignored. This is so that plugins that need to do initialization for every connection can be assured they will run. Return values are ignored.

### hook_init_http (next, Server)

If http listeners are are enabled in http.ini and the express module loaded, the express library will be located at Server.http.express. More importantly, the express [app / instance](http://expressjs.com/4x/api.html#app) will be located at Server.http.app. Plugins can register routes on the app just as they would with any [Express.js](http://expressjs.com/) app.

### hook_init_wss (next, Server)

If express loaded, an attempt is made to load [ws](https://www.npmjs.com/package/ws), the websocket server. If it succeeds, the wss server will be located at Server.http.wss. Because of how websockets work, only one websocket plugin will work at a time. One plugin using wss is [watch](https://github.com/haraka/Haraka/tree/master/plugins/watch).

### pre_send_trans_email (next, fake_connection)

The `fake` connection here is a holder for a new transaction object. It only has the log methods and a `transaction` property
so don't expect it to behave like a a real connection object. This hook is designed so you can add headers and modify mails
sent via `outbound.send_email()`, see the dkim plugin for an example.

## Hook Order

The ordering of hooks is determined by the SMTP protocol. Knowledge of [RFC 5321](http://tools.ietf.org/html/rfc5321) is beneficial.

##### Typical Inbound Connection

- hook_connect_init
- hook_lookup_rdns
- hook_connect
- hook_helo **OR** hook_ehlo
  - hook_helo
  - hook_ehlo (when ESMTP is desired, allows extensions such as STARTTLS, AUTH, SIZE etc.)
    - hook_capabilities
    - *hook_unrecognized_command* is run for each ESMTP extension the client requests (e.g. STARTTLS, AUTH etc.)
  - hook_mail
  - hook_rcpt (once per-recipient)
  - hook_rcpt_ok (for every recipient that hook_rcpt returned `next(OK)` for)
  - hook_data
  - _[attachment hooks]_
  - hook_data_post
  - hook_queue **OR** hook_queue_outbound
  - hook_queue_ok (called if hook_queue or hook_queue_outbound returns `next(OK)`)
- hook_quit **OR** hook_rset **OR** hook_helo **OR** hook_ehlo (after a message has been sent or rejected, the client can disconnect or start a new transaction with RSET, EHLO or HELO)
  - hook_reset_transaction
- hook_disconnect

##### Typical Outbound mail

By 'outbound' we mean messages using Haraka's built-in queue and delivery
mechanism. The Outbound queue is used when `connection.relaying = true` is set during the transaction and `hook_queue_outbound` is called to queue the message.

The Outbound hook ordering mirrors the Inbound hook order above until after `hook_queue_outbound`, which is followed by:

- hook_send_email
- hook_route
- hook_get_mx (unless hook_route set a relay)
- at least one of:
  - hook_delivered (once per delivery domain with at least one successful recipient)
  - hook_deferred (once per delivery domain where at least one recipient or connection was deferred)
  - hook_bounce (once per delivery domain where the recipient(s) or message was rejected by the destination)

## Plugin Run Order

Plugins are run on each hook in the order that they are specified in `config/plugins`. When a plugin returns anything other than `next()` on a hook, all subsequent plugins due to run on that hook are skipped (exceptions: connect_init, reset_transaction, disconnect).

This is important as some plugins might rely on `results` or `notes` that have been set by plugins that need to run before them. This should be noted in the plugins documentation. Make sure to read it.

If you are writing a complex plugin, you may have to split it into multiple plugins to run in a specific order e.g. you want hook_deny to run last after all other plugins and hook_lookup_rdns to run first, then you can explicitly register your hooks and provide a `priority` value which is an integer between -100 (highest priority) to 100 (lowest priority) which defaults to 0 (zero) if not supplied. You can apply a priority to your hook in the following way:

```js
export function register() {
  this.register_hook('connect', 'do_connect_stuff', -100)
}
```

This would ensure that your `do_connect_stuff` function will run before any other
plugins registered on the `connect` hook, regardless of the order it was
specified in `config/plugins`.

Check the order that the plugins will run on each hook by running:

`haraka -o -c /path/to/config`

## Skipping Plugins

Plugins can be skipped at runtime by pushing the name of the plugin into the `skip_plugins` array in `transaction.notes`. This array is reset for every transaction and once a plugin is added to the list, it will not run any hooks in that plugin for the remainder of the transaction. For example, one could create a whitelist plugin that skipped `spamassassin` if the sender was in a whitelist.

## Logging

Plugins inherit all the logging methods of `logger.js`, which are:

- logprotocol
- logdebug
- loginfo
- lognotice
- logwarn
- logerror
- logcrit
- logalert
- logemerg

If plugins throw an exception when in a hook, the exception will be caught and generate a logcrit level error. However, exceptions will not be caught as gracefully when plugins are running async code. Use error codes for that, log the error, and run your next() function appropriately.

## Sharing State

There are several cases where you might need to share information between plugins. This is done using `notes` - there are three types available:

- server.notes

  Available in all plugins. This is created at PID start-up and is shared amongst all plugins on the same PID and listener. Typical uses for notes at this level would be to share database connections between multiple plugins or connection pools etc.

- connection.notes

  Available on any hook that passes 'connection' as a function parameter. This is shared amongst all plugins for a single connection and is destroyed after the client disconnects. Typical uses for notes at this level would be to store information about the connected client e.g. rDNS names, HELO/EHLO, white/black list status etc.

- connection.transaction.notes

  Available on any hook that passes 'connection' as a function parameter between hook_mail and hook_data_post.
  This is shared amongst all plugins for this transaction (e.g. MAIL FROM through until a message is received or the connection is reset). Typical uses for notes at this level would be to store information on things like greylisting which uses client, sender and recipient information etc.

- hmail.todo.notes

  Available on any outbound hook that passes `hmail` as a function parameter. This is the same object as 'connection.transaction.notes', so anything you store in the transaction notes is automatically available in the
  outbound functions here.

All of these notes are JS objects - use them as simple key/value store e.g.

    connection.transaction.notes.test = 'testing';

## Plugins as Modules

Plugins as NPM modules are named with the `haraka-plugin` prefix. Therefore, a plugin that frobnobricates might be called `haraka-plugin-frobnobricate` and published to NPM with that name. The prefix is not required in the
`config/plugins` file.

A plugin file in the `plugins` directory that isn't an ES module (a script that assigns to `exports`) still loads, in the Haraka plugin sandbox, but script plugins are deprecated: Haraka logs a notice for each. Convert one by exporting its functions:

```js
// script plugin (deprecated)
exports.hook_rcpt = function (next, connection, params) {}

// ES module plugin
export function hook_rcpt(next, connection, params) {}
```

Script plugins have a custom `require()` which allows loading core Haraka modules via specifying `require('./name')` (note the `./` prefix). Although the core modules aren't in the same folder, the custom `require` intercepts this and look for core modules. Note that if there is a module in your plugins folder of the same name that will not take preference, so avoid using names similar to core modules.

ES module and npm plugins load a core Haraka module with `this.haraka_require('name')`. The return codes (`OK`, `DENY`, ...) and `server` are globals for them, as in the sandbox; `connection.server` is the same object as `server`.

npm plugins support default config in their local `config` directory. See the "Default Config and Overrides" section in [haraka-config](https://github.com/haraka/haraka-config#default-config-and-overrides).

### Inheriting from another plugin

A plugin can inherit methods from another plugin by calling `plugin.inherits(name)` from its `register()`. The parent's exported methods become available on `this` (without overwriting any methods the child has already defined), and the parent's `register()` runs in the child's context. `rcpt_to.host_list_base` is a typical parent used by multiple `rcpt_to.*` plugins.

```js
export function register() {
    this.inherits('rcpt_to.host_list_base')
    this.register_hook('rcpt', 'my_rcpt')
}
```

### Deprecated plugin names

Some plugin names have been folded into newer packages — for example `connect.fcrdns` is now `fcrdns`, `dnsbl` is now `dns-list`, and `rate_limit` / `max_unrecognized_commands` are now `limit`. Haraka logs a notice and loads the replacement automatically; the full mapping lives in `plugins.js → plugins.deprecated`.

## Shutdown

On graceful reload, Haraka will call a plugin's `shutdown` method.

This is so you can clear any timers or intervals, or shut down any connections to remote servers. See [Issue 2024](https://github.com/haraka/Haraka/issues/2024).

e.g.

```js
export function shutdown() {
  clearInterval(this._interval)
}
```

If you don't implement this in your plugin and have a connection open or a timer running then Haraka will take 30 seconds to shut down and have to forcibly kill your process.

Note: This only applies when running with a `nodes=...` value in smtp.ini.

## See also, [Results](Results.md)

## Further Reading

Read about the [Connection](Connection.md) object.

Outbound hooks are [also documented](Outbound.md).
