# queue/smtp_forward

==================

This plugin delivers to another mail server. This is a common setup when you want to have a mail server with a solid pedigree of outbound delivery to other hosts, and inbound delivery to users.

In comparison to `queue/smtp_proxy`, this plugin waits until queue time to attempt the ongoing connection. This can be a benefit in reducing connections to your inbound mail server when you have content filtering (such as spamassassin) enabled. A possible downside is that it also delays recipient validation that the ongoing mail server may provide until queue time.

## Configuration

---

Configuration is stored in smtp_forward.ini in the following keys:

- enable_outbound=[true]

  SMTP forward outbound messages (set to false to enable Haraka's separate Outbound mail routing (MX based delivery)).

- host=HOST

  The host to connect to.

- port=PORT

  The port to connect to. Default: 25

- connect_timeout=SECONDS

  The maximum amount of time to wait when creating a new connection to the host. Default: 30 seconds.

- timeout=SECONDS

  The amount of seconds to let a backend connection live idle in the connection pool. This should always be less than the global plugin timeout, which should in turn be less than the connection timeout.

- max_connections=NUMBER

  Maximum number of connections at any given time. Default: 1000

- tls=MODE

  STARTTLS policy toward the forward host. Default: `none`. See [STARTTLS to other servers](../tls.md#starttls-to-other-servers). This plugin does not work with implicit SMTP over TLS.

- auth_type=[plain\|login]

  Enable PLAIN or LOGIN SMTP AUTH. This is required to enable AUTH.

- auth_user=USERNAME

  SMTP AUTH username to use.

- auth_pass=PASSWORD

  SMTP AUTH password to use.

- queue

  Which queue plugin to use. Default: undefined. The default bahavior is to use smtp_forward for inbound connections and outbound for relaying connections. This option is used for complex mail routes.

- check_sender=false

  Requires that sender domains defined in smtp_forward.ini (see Per-Domain below) have relaying privileges. This is a form of spoof prevention and assumes that any mail clients have relaying or AUTH privileges. This is usually the case.

- check_recipient=false

  By default, Haraka accepts no emails until a recipient plugin has been configured to accept mails for a domain. The simplest common case is the in_host_list plugin with a list of domains in config/host_list. An alternative is to set `check_recipient=true` and list each domain in a definition block in smtp_forward.ini (see Per-Domain Configuration). An example for two domains:

  [example.com]
  [example.net]

- [tls]

Client STARTTLS options are assembled by merging:

1. `tls.ini` `[main]` — the global Haraka TLS config
2. `smtp_forward.ini` `[tls]` — overrides. Anything set here wins.

Example `smtp_forward.ini` `[tls]` section:

    [tls]
    rejectUnauthorized=true
    minVersion=TLSv1.2
    ; tls=none for this backend
    no_tls_hosts[]=10.0.0.5
    ; tls=verified for this backend
    force_tls_hosts[]=relay.example

Per-domain sections take their own `tls` (default `none`). When `enable_outbound` routes a domain through outbound, that domain's `tls` (if set) applies there too. Per-domain TLS cipher/cert overrides are not currently supported.

Changes to `tls.ini` require a Haraka restart to apply to the forward path; changes to `smtp_forward.ini` are picked up by the existing reload hook.

# Per-Domain Configuration

More specific forward routes for domains can be defined. The domain is chosen based on the value of the `domain_selector` config variable.

When `domain_selector` is set to `rcpt_to` (the default), each recipient is forwarded by its own domain's route. See [Split host forward routing](#split-host-forward-routing).

When `domain_selector` is set to `mail_from`, it first searches for configuration using the complete email address, falls back to the domain if not found, then to main configuration.

enable_outbound can be set or unset on a per-domain level to enable or disable forwarding for specific domains.

    # default SMTP host
    host=1.2.3.4
    # auth_type=plain
    # auth_user=user
    # auth_user=pass

    [example1.com]
    host=1.2.3.5
    # auth_type=plain
    # auth_user=user
    # auth_pass=pass

    [email@example1.com]
    host=1.2.3.5
    # auth_type=plain
    # auth_user=user
    # auth_pass=pass

    [example2.com]
    host=1.2.3.5

    [example3.com]
    host=1.2.3.6

    [example4.com]
    enable\_outbound=false

# Split host forward routing

When an incoming email transaction has multiple recipients with different forward routes, recipients to subsequent forward routes are deferred. Example: an incoming email transaction has recipients user@example1.com, user@example2.com, and user@example3.com. The first two recipients will be accepted (they share the same forward destination) and the latter will be deferred. It will arrive in a future delivery attempt by the remote. Recipients share a route when the host and port (or `forwarding_host_pool`), `auth_*` and TLS settings are the same.

Recipients of relaying clients aren't deferred, nor are the targets of an alias that spans routes. Each route gets its own SMTP session, one after another. When one fails, its response answers the whole message, so a retry sends another copy to the backends that already accepted it. All of a message's sessions share the plugin's timeout, so when messages span slow backends, raise it in `config/queue/smtp_forward.timeout`.

A plugin that overrides denials, such as [karma](https://github.com/haraka/haraka-plugin-karma), can override the deferral too. Each route then gets its own session. Add `queue/smtp_forward` to the `plugins` in karma's `[deny_excludes]`.

A domain section without a `host` or `forwarding_host_pool` uses the main destination, and the main `auth_*` and TLS settings it doesn't set itself. A section without a `port` uses the main port, or 25.

The same goes for mail that `enable_outbound=false` leaves to outbound, but only when `tls` is `required`, `verified` or `none`. Without one of these, outbound delivers without the main login and logs a warning. With `tls=none`, the login is sent in plaintext. With `required` or `verified`, mail to a host that doesn't offer STARTTLS is deferred.

Outbound doesn't use the `[tls]` section above. Where `rejectUnauthorized` or `force_tls_hosts` calls for a verified certificate, it gets the main login only with `tls=verified`. An IP address in `force_tls_hosts` can belong to any `host` set by name, so it counts for all of those.
