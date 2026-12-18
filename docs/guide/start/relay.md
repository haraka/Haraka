# Relay mail from your app

Put Haraka v4 between your application and the internet: the app submits over SMTP with a password, and Haraka signs
with DKIM, delivers, retries and handles the bounces.

## Install

Send from a subdomain, such as `notify.example.com`. Its MX points at Haraka, so bounces come back to it, and the
domain's own mail stays where it is.

```sh
sudo npm i -g haraka-suite
sudo useradd --system --create-home --home-dir /srv/haraka haraka
sudo -u haraka haraka-suite quickstart notify.example.com --dir /srv/haraka --ip 203.0.113.10
```

Then run it as a service, publish the DNS records and turn on Let's Encrypt as in
[A mail server in 15 minutes](mail-server.md#run-it-as-a-service). Quickstart sets up the whole suite; the mailbox
parts (IMAP, webmail) let you read the bounces.

## An account for the app

```sh
sudo -u haraka haraka-suite auth -c /srv/haraka user add shop --email noreply@notify.example.com \
  --email billing@notify.example.com
sudo -u haraka haraka-suite auth -c /srv/haraka app-password shop --label web --scope smtp
```

The second command prints the app password (the first column), the password's id and its scope. With the `smtp`
scope it works for SMTP only. Revoke it in the admin UI; `sudo -u haraka haraka-suite auth -c /srv/haraka user
sign-out-everywhere shop` revokes all of them.

Give the app these settings:

| | |
| --- | --- |
| Host | `mail.notify.example.com` |
| Port | 587 (STARTTLS) or 465 (TLS) |
| AUTH | PLAIN or LOGIN, user `shop`, the app password |
| From and envelope sender | one of the account's addresses |

Submission requires AUTH. Any other From or envelope sender gets `550 5.7.1 <addr> is not an address you may send
as`; an alias pointing at the account does not count. Test it with [swaks](https://jetmore.org/john/code/swaks/):

```sh
swaks --server mail.notify.example.com:587 --tls --auth PLAIN --auth-user shop --auth-password '<app password>' \
  --from noreply@notify.example.com --to you@gmail.com
```

## DKIM

Quickstart made a DKIM key for `notify.example.com`, and the `dkim_sign` plugin in `config/plugins` signs each relayed
message with the key of its From domain (`d=notify.example.com`, aligned for DMARC). Rotate keys under **Domains** in
the admin UI. To send as another domain, add it there too: it gets its own key and DNS records. The same with the admin
token:

```sh
sudo -u haraka haraka-suite auth -c /srv/haraka domain add example.net
curl -X POST -H "Authorization: Bearer $(sudo -u haraka cat /srv/haraka/data/admin.token)" -H 'Content-Type: application/json' \
  --data '{}' https://mail.notify.example.com/api/v1/onboard/domains/example.net/dkim
```

The answer holds the TXT record to publish.

## A footer

To put a footer or disclaimer on what the app sends, add `footer` to `config/plugins` and write `config/footer.ini`:

```ini
[main]
text = -- \nSent by Example Shop
html = <p style="color:#666">Sent by Example Shop</p>
```

It goes on relayed and submitted mail only, once per message: after the text, and before `</body>` in the HTML.
Attachments and forwarded messages stay as they are, and the DKIM signature covers the footer. A `[domain:<domain>]`
section sets another footer for one sender domain ([footer README](../../../packages/kernel/haraka/README.md#footer-srcfooter)).

## Delivery

Outbound looks up each recipient domain's MX and delivers over STARTTLS where offered, MTA-STS enforced. A `4xx` reply
is retried (after 1, 5, 10, 20 and 40 minutes, then hours apart), a `5xx` bounces at once, and a message still
undelivered after 5 days bounces; the sender gets a delay notice after 4 hours. `outbound.ini [retry]` sets the
schedule, `[relay]` sends everything through a smarthost instead
([outbound README](../../../packages/kernel/haraka/README.md#configuration)).

The **Queue** page of the admin UI lists what waits, why, and when it is tried next; `sudo -u haraka haraka-suite
--qlist -c /srv/haraka` lists it in the shell. `sudo -u haraka haraka-suite explain <id> -c /srv/haraka`, with the
queue id from the `250` reply or the log, shows every decision about a message.

## Bounces

A bounce (RFC 3464 report) goes to the envelope sender. Here that is `noreply@notify.example.com`, a mailbox of the
`shop` account: read it with IMAP or the webmail.

For bounces your app acts on, add two services to `config/services`, after `outbound`:

```
suppression
bulk-events
```

and a sink in `config/bulk-events.ini`:

```ini
[webhook]
url = https://app.example.com/hooks/mail
secret = a-long-random-string
```

- **Suppression**: a hard bounce (an unknown mailbox or domain) puts the address on the suppression list. The next
  message to it gets `550 5.7.1 <addr> is on the suppression list (bounce)` at RCPT, so the app sees the refusal at
  once.
- **Events**: each queued, delivered, deferred, bounced or expired recipient is a JSON event sent to the webhook, with
  the reply and its category (`invalid_recipient`, `mailbox_full`, `spam`, …).

[Bulk sending](bulk.md#events) covers both: the event fields, signatures, the list's admin API and feedback loops.
