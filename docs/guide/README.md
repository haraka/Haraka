# Haraka v4 user guide

Haraka v4 is one server for a mail domain: SMTP in and out, IMAP, POP3, JMAP, ManageSieve, a webmail at `/webmail`
and an admin UI at `/admin`. Step-by-step guides start at [A mail server in 15 minutes](start/mail-server.md).

## Install

### From npm

Node 24.22 or later; how to get it, the install and the systemd unit are in
[A mail server in 15 minutes](start/mail-server.md#install).

`haraka-suite` is the whole server: every `npx haraka …` command in this guide is `haraka-suite …` here. `npm i -g
haraka` installs the mail server alone (SMTP in and out, the v3 plugins) as the `haraka` command; with haraka-suite
also installed globally, `haraka` runs the whole server too. In a project, `npm i haraka-suite` gives `npx haraka`.

### Quickstart

A trial from a checkout of [haraka/Haraka](https://github.com/haraka/Haraka), branch `v4`, as your own user:
quickstart writes the install to `.work/trial` in the checkout and adds 10000 to every port (SMTP on 10025, submission
on 10587, the web UI on 10443, all on 127.0.0.1), so it needs no root.

```sh
git clone -b v4 https://github.com/haraka/Haraka.git && cd Haraka
npm ci
npm run quickstart -- example.com --dir .work/trial --port-offset 10000
npx haraka -c .work/trial
```

A real install (its own user, `/srv/haraka`, the standard ports) follows [A mail server in 15 minutes](start/mail-server.md).
A systemd unit starts the same `haraka` bin: `ExecStart=/usr/bin/node <checkout>/node_modules/.bin/haraka -c
/srv/haraka` with `WorkingDirectory=<checkout>`. `packages/kernel/haraka/src/cli.ts` is the mail server without the
suite and refuses a suite install.

Quickstart writes `config/`, `data/` and `queue/` under the install dir. It creates the first operator
(`admin@<domain>`, password printed once), the domain's `postmaster@` and `abuse@` aliases, a DKIM key and a
self-signed certificate. It prints the DNS records to publish and checks them on the zone's name servers, never
through the server's resolver, so its cache holds no "no record" answer once you publish them. It refuses a directory
that holds a config; run it again there only with `--force`, which keeps the admin and the DKIM key. The config goes
into place only once all of it is written, so a run that died needs no `--force`.

The certificate is self-signed. Set `[acme] enabled=true` in `config/onboard.ini` for Let's Encrypt (HTTP-01 on port
80), or put your own certificate in `config/tls_key.pem` and `config/tls_cert.pem`.

### Docker

Each release publishes the whole server as `ghcr.io/haraka/haraka` for amd64 and arm64. Tags: the version
(`4.0.0`), `4` and `latest` for the newest release, `next` for the newest prerelease (the only one until 4.0.0, so the
examples use it). The image runs as a non-root user and keeps the install (config, mail, queue) in one volume at
`/data`. Install Docker as [docs.docker.com](https://docs.docker.com/engine/install/) says, and run `docker` as root or
as a member of the `docker` group.

```sh
docker run -d --name haraka --restart unless-stopped --read-only --tmpfs /tmp \
  -e HARAKA_DOMAIN=example.com -e HARAKA_PUBLIC_IPS=203.0.113.10 -v haraka-data:/data \
  -p 25:25 -p 587:587 -p 465:465 -p 143:143 -p 993:993 -p 80:80 -p 443:443 \
  ghcr.io/haraka/haraka:next
docker logs haraka                          # the DNS records to publish
docker exec haraka cat /data/admin.password
```

The first start on an empty volume runs quickstart for `HARAKA_DOMAIN`. `HARAKA_PUBLIC_IPS` (space-separated) are
the server's public addresses: without them the printed records have no A/AAAA record and SPF names no address.
`HARAKA_HOST` (the mail host name, default `mail.<domain>`) and `HARAKA_ADMIN` are optional. The admin password goes
into `/data/admin.password` (mode 0600), never into the container log or a command line. Later starts run the install
in the volume and ignore these variables. POP3 (110, 995) and ManageSieve (4190) listen too; publish them to use them.

Building your own image: run it as a non-root user (`USER`). Docker 20.10 and later set
`net.ipv4.ip_unprivileged_port_start=0` in every container, so that user binds port 25 without capabilities; elsewhere
pass `--sysctl net.ipv4.ip_unprivileged_port_start=0`. A start as root logs a warning.

The CLI runs in the container, as the server's user:

```sh
docker exec haraka haraka-suite config check -c /data
echo 'their-password' | docker exec -i haraka haraka-suite auth -c /data user add alice@example.com --password-stdin
```

With Compose, from a checkout (it builds the image when the registry has no `4` yet):

```sh
HARAKA_DOMAIN=example.com docker compose -f packages/kernel/suite/docker/compose.yaml up -d
docker compose -f packages/kernel/suite/docker/compose.yaml exec haraka cat /data/admin.password
```

`--profile filter` adds Rspamd and Valkey for spam scoring; `compose.yaml` says how to enable the check.

## Ports

| Port      | Use                                                                                       |
| --------- | ----------------------------------------------------------------------------------------- |
| 25        | inbound MX (STARTTLS)                                                                     |
| 587       | submission (STARTTLS, AUTH required)                                                      |
| 465       | submission over implicit TLS                                                              |
| 143 / 993 | IMAP (STARTTLS) / IMAPS                                                                   |
| 4190      | ManageSieve                                                                               |
| 80        | ACME HTTP-01 challenges; every other request redirects to 443                             |
| 443       | HTTPS: webmail, JMAP, CalDAV/CardDAV, WebDAV files, admin, autoconfig, MTA-STS policy, a static website |

Listeners are `[listener:<name>]` sections in `smtp.ini`, `imap.ini`, `managesieve.ini`, `http.ini`.

To take AUTH off port 25 while users submit on 587 and 465, set `[listener:mx] auth = none`: EHLO lists no AUTH
there and an AUTH command gets `500 5.5.1 Unrecognized command`. The submission listeners keep `auth = required`
and advertise the mechanisms of `auth.ini [main] mechanisms`.

### Post-quantum TLS

Every listener and the outbound SMTP client offer the `X25519MLKEM768` hybrid key exchange (ML-KEM-768 with X25519)
and fall back to X25519 when the peer lacks it. This protects recorded traffic from later decryption by a quantum
computer. It needs OpenSSL 3.5 or later, which official Node 24.22+ builds ship; a Node linked to an older system
OpenSSL logs a warning at startup. Outbound delivery records the negotiated group in its TLS attempts.

## Setting up DNS

Open the domain in the admin UI (**Domains** → the domain → the **DNS** tab, or the setup wizard's records step). The
tab first says where the DNS is hosted: "Your DNS is hosted at Amazon Route 53 (zone example.com)", found from the zone's SOA and NS
records.

### Route 53 or Cloudflare: one button

1. Enter credentials once per DNS host (per tenant; a tenant's credentials serve only its own domains). They are
   checked against the host, stored encrypted under `auth.ini [main] secret_key`, and never shown again.
   - Route 53: an access key, or the server's own AWS role (an EC2 instance profile; operators only, and never for a
     tenant's domain). The card shows the IAM policy
     the key needs, limited to the hosted zone: `route53:GetHostedZone`, `ListResourceRecordSets` and
     `ChangeResourceRecordSets` on `arn:aws:route53:::hostedzone/<id>`, plus `ListHostedZonesByName` on `*` unless you
     enter the hosted zone id.
   - Cloudflare: an API token with **Zone · DNS · Edit** on that zone only.
2. **Preview changes** lists every record: create, update (only what this server published before), unchanged,
   conflict, or by hand (a name outside the zone). Conflicts are someone else's records: an existing SPF record
   (the preview shows the merged record), an MX that sends mail elsewhere, a record where a CNAME must go, a name
   Cloudflare proxies. Tick the **Replace** box of each one to change.
3. **Apply N changes** writes only those changes, keeps every other record at the name, and opens a window that waits for
   them. Each record goes from **Publishing** to **Published** (the zone's own name servers have it) to **Visible**
   (an independent resolver, the path receivers use, has shown it), with a timer; the window checks again with backoff and
   says when every record is visible. With `[acme] enabled`, it also shows the certificate for the `mta-sts`,
   `autoconfig` and `autodiscover` names, which the server orders as soon as their records are published.

#### How the DNS check reads DNS

Each record is looked up at every resolver in `onboard.ini [dns] check_resolvers` (`host` or `host:port`; empty =
each of this machine's system resolvers on its own, so a cache on the machine does not hide what the others see). A
resolver on loopback is this server's own cache; list a public resolver there only if you want it asked. A record
that any resolver does not show is also asked of the zone's name servers, found through its NS records. A resolver
whose lookup failed shows nothing: it never passes the verdict to this machine's own cache.

- **OK**: the name servers have exactly the right record, or every resolver shows it. Resolver caches never change
  the status, never fail the check and never count as warnings.
- **Propagating**: a neutral chip and a note, "Some resolvers still serve the old answer for about N more minutes",
  under an OK record while a resolver does not show it yet. The toggle lists what each source saw: "seen", or
  "not seen" with the minutes its cache has left (the resolver's own count, else the zone's negative TTL, the
  lower of the SOA record's TTL and its MINIMUM field: 15 minutes on Route 53). The summary says "N records still
  propagating". The publish window waits for these records to become **Visible**, and the server orders a client
  host's certificate only then (the CA asks resolvers, not just the name servers). After five minutes it offers **Keep
  waiting 5 more minutes** or **Close**.
- **Visible** (`visible` in the report): the name servers have the record right and an independent resolver showed it
  within the last 15 minutes. A re-check does not take it back: the server remembers the last sighting of each record
  (in memory, bounded, forgotten when the expected value changes or the name servers lose the record) and says "seen
  by 172.31.0.2 at 21:38".
- **Missing** or **Wrong**: the name servers lack the record or hold another value, whatever resolvers show.
- **Warning**: the name servers have the record and no resolver has shown it a minute after the negative TTL has
  passed. A cache cannot explain that: check that the domain's NS records at its registrar name those servers.
- **Could not check** (`unknown`): every source's lookup failed (timeout, SERVFAIL, refused). The page names the
  lookup, the resolver and the reason. It is asked once more after a short pause first, and it never fails the check
  by itself.

**Found** shows what the deciding source holds; the note under a record lists what each source saw when they differ.
**Re-check** always asks again; the server keeps no answer between checks. After a publish, and when a re-check finds
this machine's own resolver holding an old answer the name servers contradict, the server runs
`<flush_command> flush_zone <name>` (`[dns] flush_command`, default `unbound-control`) and asks again. It does nothing
when the program is not installed or the setting is empty. Unbound needs `remote-control: control-enable: yes`.

### Other DNS hosts

The card links to the host's instructions. Copy each value from the records table, or **Download zone file** to
import it. The records are the ones quickstart prints: MX, A/AAAA for the mail host, SPF, DKIM, DMARC (starts at
`p=quarantine`), MTA-STS and TLS-RPT, client SRV records, `autoconfig`/`autodiscover`, and CalDAV/CardDAV discovery
(`SRV` and `TXT path=/dav/` at `_caldavs._tcp` and `_carddavs._tcp`).

### Reverse DNS and port 25

Reverse DNS (PTR) is set by whoever owns the address, not in your zone: ask your hosting provider to point each
address at the mail host. On an AWS Elastic IP:

```sh
aws ec2 modify-address-attribute --allocation-id eipalloc-... --domain-name mail.example.com
```

The A record must resolve to the address first. Many clouds also block outbound port 25 for new accounts (on AWS,
request removal of the email sending limitation); the DNS check probes it (`onboard.ini [doctor] port25_probe`).

### Keeping it right

The server checks every domain's DNS each hour (`onboard.ini [monitor] interval`). While a check fails, every admin
page shows a red banner (amber for advice) naming the domain and the record, linked to the check; each problem says
why it matters and the exact value to set. It also catches the common traps: several SPF records, SPF over 10 DNS
lookups, DMARC `p=quarantine`/`p=reject` before the DKIM key verifies, a CNAME at the domain itself, an MX pointing
elsewhere and a missing or wrong PTR. Tenant admins see only their own domains. The metric `haraka_dns_checks{status}`
counts the checks for alerting.

## Domains and users

Sign in to `https://<host>/admin/` as the operator.

- **Domains**: add a domain; the wizard shows its DNS records, publishes them where it can (see
  [Setting up DNS](#setting-up-dns)) and checks them live. DKIM keys rotate from the same page.
  A new domain comes with `postmaster@` and `abuse@` (RFC 5321 §4.5.1, RFC 2142), aliases of its first admin. Repoint
  or delete them under **Aliases** as you like. `npx haraka roles ensure -c <dir>` adds the missing ones to every local
  domain (an install from before this release) and prints what it added.
- **Relay and alias domains, catch-all**: on **Add domain**, an operator picks the kind. *Relay*: mail for the domain is
  accepted and forwarded. *Alias*: each address is delivered to the same name at the domain it is an alias of. A domain's page changes
  the kind later (**Mail handling**) and sets or clears the **Catch-all** account, which receives mail for addresses at a
  local domain that no account, alias or list holds. Without one, that mail is refused.
- **Subaddresses**: `matt+news@` reaches `matt@` (RFC 5233). A domain's page sets which characters start a tag: with
  `+-`, `matt-news@` does too. Empty means none; unset follows auth.ini `[main] separators` (default `+`). The longest
  existing address wins: `mary-jane+news@` reaches `mary-jane@` before `mary@`. Mailing-list addresses
  (`team+subscribe@`, the bounce and unsubscribe addresses in list mail) reach the list whatever the setting. From the
  shell: `haraka auth domain set <domain> --separators <chars>|default`. LDAP domains use auth.ini's.
- **Accounts**: add users (with a password, quota and roles, so an operator or tenant admin in one step), aliases and
  groups.
- **App passwords**: each user creates them under **My account** in the admin UI. Use one per client; scopes limit it to
  `smtp`, `imap`, `pop3`, `sieve`, `http` or `files`.
- **Language**: a domain's page has a **Language** card, *Default language*, for people of the domain who chose none:
  *Server default*, *English* or *Français (Canada)*. From the shell: `haraka auth domain set <domain> --language
  en|fr-CA|default`. The server default is `i18n.ini [main] language`. [Languages](languages.md) covers the whole setting.
- **Forwarding**: mail that leaves through an alias, a group or a Sieve `redirect` is sealed with ARC (RFC 8617) as the
  install's domain, signed with its DKIM key, so the receiver still sees the sender's SPF, DKIM and DMARC results.
  Quickstart writes `arc.ini [seal] domain`; without it nothing is sealed. The envelope sender is rewritten (SRS) with
  `deliver.ini [srs] secret`.

From the shell: `npx haraka auth -c <dir> user add …`.

## Mail clients

Thunderbird, Outlook and Apple Mail configure themselves from the email address (autoconfig, Autodiscover,
`.mobileconfig`). Manual settings:

|      | Server                            | Port                        | Security | Auth                     |
| ---- | --------------------------------- | --------------------------- | -------- | ------------------------ |
| IMAP | mail host                         | 993                         | TLS      | password or app password |
| SMTP | mail host                         | 465 (TLS) or 587 (STARTTLS) |          | same                     |
| POP3 | mail host                         | 995                         | TLS      | same                     |
| JMAP | `https://<host>/.well-known/jmap` | 443                         | TLS      | same                     |

The username is the full email address.

## Calendars and contacts

Every account has a calendar (`Calendar`) and an address book (`Contacts`), created on its first use. They sync over
CalDAV and CardDAV at `https://<host>/dav/` and over JMAP; the webmail uses JMAP. Quickstart prints both URLs.

Use an app password with the `http` scope for each calendar or contacts app (see [Domains and users](#domains-and-users)).
The username is the full email address.

- **iPhone, iPad, Mac**: open `https://<host>/mobileconfig?email=<you@domain>` in Safari and install the profile
  (Settings → General → VPN & Device Management on iOS; System Settings → Privacy & Security → Profiles on macOS). One
  profile adds the mail, calendar and contacts accounts; each asks for the app password. The profile is signed with the
  server's TLS certificate, so the device shows it "Verified" when that certificate comes from a CA it trusts (Let's
  Encrypt via `[acme]`); with a self-signed certificate it warns that the profile is not verified.
  Without the profile: Settings → Calendar → Accounts → Add Account → Other → Add CalDAV Account, server `<host>`
  (contacts: Add CardDAV Account).
- **Thunderbird**: add the mail account first. Its autoconfig file names the CalDAV and CardDAV URL. To add them by
  hand: Address Book → New Address Book → Add CardDAV Address Book, and Calendar → New Calendar → On the Network, both
  with your address and `https://<host>/dav/`.
- **DAVx⁵ (Android)**: add an account with "Login with email address" and the app password. It finds the server from
  the `_caldavs._tcp`/`_carddavs._tcp` records. Without them, choose "Login with URL and user name" and enter
  `https://<host>/dav/`.

Discovery from a bare address needs the SRV and TXT records from [Setting up DNS](#setting-up-dns). Without them, clients try
`https://<domain>/.well-known/caldav` and `/.well-known/carddav`. The mail host answers both with a redirect to
`/dav/`; if your domain's website runs elsewhere, have it redirect both paths to `https://<host>/dav/`. The DNS check
tests the records and the redirects.

## Files

Every account has folders and files, reachable over WebDAV at `https://<host>/dav/files/<account>/`, in the webmail and
over JMAP. Use an app password with the `files` scope for a mounted drive. Files share the account's storage quota with
mail. A domain's page has a **Files** switch. [Files](files.md) has the mount steps, sharing, Trash and limits.

## Webmail

`https://<host>/webmail/`. Sign in with your address and password, or press **Use a passkey**. Press `?` for the keyboard shortcuts. Search
accepts `from:`, `to:`, `subject:`, `has:attachment`, `before:`, `after:` and more; the operators stay English in every
language. Settings hold identities (name, Reply-To, a Bcc address added to each message sent from it, plain and rich-text signatures), the vacation reply and the language: **Settings → Appearance →
Language** is *Automatic* (your browser's language), *English* or *Français (Canada)*, and follows you to every device
([Languages](languages.md)).

**Settings → Appearance** holds the theme, the accent colour (blue, violet, teal, green, rose or orange), the density
(*Comfortable* or *Compact*), the reading pane (*Off*, *Right* or *Bottom*) and what the message list shows (a preview of
each message, the sender's initials). These choices follow your account to every device, like the language; the device
also keeps a copy so the page opens in the right theme. The *Theme and layout* button in the top bar changes the theme,
the density and the reading pane without leaving the mail.

**Settings → Appearance → Compose window** chooses where a new message, a reply or a forward opens: *Full pane* (the
default) or *Docked*. The choice stays on the device and does not follow your account, because it depends on the screen.
A docked window floats at the bottom right and is 520 px wide. Several can be open at once: those that do not fit
side by side fold to a title bar, and at most six windows are open. Each window has *Minimize*, *Open in the full pane*
and *Close* buttons. `Esc` closes a window and saves its draft in Drafts, and `Ctrl+Enter` sends it. Autosaved drafts,
attachments, rich text, *Send later* and *Undo* work as in the full pane. On a phone, or in a window narrower than 701
pixels, a message always opens in the full pane, and a second message closes and saves the first. The command palette
has *Compose window: Docked* and *Compose window: Full pane*.

Press `Ctrl+K` (`⌘K` on a Mac) for the command palette. Type to find a command and press `Enter`: go to a folder,
Calendar, Contacts or Files, compose, search, open Settings or one of its pages, change the theme, accent colour, density
or reading pane, show the shortcuts, or sign out. The arrows move through the list, `Esc` closes it, and with no text
typed it lists the commands you used last. In the rich-text editor `Ctrl+K` is left to the editor; the palette opens from
the other fields. The storage meter under the folders shows how much of the account's storage is used. It turns to a
warning colour from 80 % and to an error colour from 95 %, and is absent when the account has no storage limit.

**Labels** are coloured tags on messages. **Settings → Labels** makes one with a name, one of 12 colours and one of 12
icons, renames or recolours it, and deletes it. The folders' sidebar lists the labels under **Labels**, and a click on
one shows its messages. A label does not move a message: it stays in its folder, and a label's list searches every
folder except Trash and Junk. Put a label on the selected conversations with the **Label** button, the `l` key, the
row's menu, the command palette (*Label as: …*) or by dragging them onto a label in the sidebar; on a phone **More
actions** has **Labels**. A chip with the label's name shows in the list and above the open message. **Settings →
Filters** has the action *Apply label*. Deleting a label takes it off every message; the dialog says how many and names
the filter rules that use it. The labels follow your account to every device and are in its backup. They belong to your
own mailbox: a shared account shows none. A message holds up to 64 keywords that are not system flags and an account up to 100
labels. IMAP clients and Sieve scripts see a label as the keyword `$label.<name>`: [Label keywords](../reference/label-keywords.md).

On a phone the open message has one top bar: Back, Archive, Delete, the previous and next conversation with your place in the list, and **More actions**
(Move to, Mark read or unread, Flag, Spam). **Reply**, **Reply all** and **Forward** stay at the bottom of the screen. A message's header shows the sender and
the date; **Details** adds the recipients, the folder and the full header, and each message's own menu (⋯) holds its source and the rest.

An open message has a shield icon in the row under the sender. Click or tap it, or press Enter or Space on it, to open a
card with the SPF, DKIM and DMARC results and whether the last connection your server saw used TLS; Esc closes it.
**Details** in the card shows the message source. The four states are verified (a DMARC pass, or a DKIM or SPF pass for
the domain in the From address), partly verified, failed (a DMARC failure) and no result recorded. Your server
wrote these results when the message arrived. The icon reads only the top `Authentication-Results` field, and only when
this server or its front MTA wrote it, and only the top `Received` field for TLS; a field a sender wrote proves nothing.
The results say whether the sender domain is genuine. They do not say the message is safe or trustworthy, and they do not
mean the message is encrypted or private. The TLS line covers only the last server-to-server hop your server saw.

The webmail and the admin UI are named after the host you open them on (`<host> mail`, `<host> admin`), so a server
with several domains shows each of them its own name. `webmail.ini` and `admin.ini` `[main] title` are shown only on a
host the server does not serve.

Settings → Notifications → *Turn on notifications* gives the browser or home-screen app Web Push, which works with the
page closed. It pushes new Inbox mail and the alerts of your events (your own account and subscribed shared calendars)
as one notification each, with the title and start time of the event. Skipped: drafts, acknowledged alerts, cancelled
events and events you declined. The server sends alerts that fell due up to 10 minutes before it started. The same
switch controls both. *Turn off notifications* on the same tab ends the push subscription on the server and in the
browser; the browser still accepts notifications from the site, so turning them on again asks nothing.

Settings → Notifications → *Show unread count on the app icon* (on by default) puts the number of unread emails in your
Inbox on the icon of a home-screen or installed app. Other folders and shared accounts do not count. No unread mail, the
setting off and signing out all clear it. iPhone and iPad need iOS 16.4, the webmail added to the Home Screen and
notifications allowed for it. Some Android launchers show a dot instead of the number. A push for new mail sets the
number and opening the webmail refreshes it. Reading mail on another device sends no push, so until you open the
webmail the number can be too high.

### Snooze

**Snooze** hides a conversation until a time you choose. Press `b`, use the clock button on a row, the **Snooze** button
of the toolbar, the conversation's menu (on a phone: **More actions**), or the command palette (*Snooze until…*), or drop
conversations on the **Snoozed** folder. Pick *Later today* (in three hours), *This evening* (18:00), *Tomorrow*,
*This weekend* (Saturday) or *Next week* (Monday), all at 08:00 except the first two, or choose a date and time. Times
are in your device's time zone. The longest snooze is one year. **Undo** in the message at the bottom takes it back.

A snoozed conversation moves to the **Snoozed** folder, which the server creates at the first snooze and keeps
subscribed. Each row there shows when it returns, and the open conversation shows the same with **Unsnooze**, which
moves it back at once. Snoozing a conversation that is already snoozed changes its time. Moving a snoozed message out
of the folder by hand, or deleting it, cancels its snooze.

The server wakes the message, so it comes back with every tab closed and while you are signed out. It goes back to the folder it was
snoozed from (the Inbox if that folder is gone), marked unread, dated at that moment, so it sits at the top of the list.
It counts as new mail: the unread count rises, and a push notification is sent when it returns to the Inbox. After a restart the server wakes at once what fell due while it was down.

**IMAP and other clients.** The Snoozed folder is an ordinary, subscribed folder with the `\Snoozed` attribute, so a
snoozed message stays visible and searchable in every client and is never lost. An IMAP client cannot snooze, and
cannot copy, move or append mail into that folder (the server answers `NO [CANNOT]`). When the message wakes, the
client sees it leave the Snoozed folder and a new message arrive, with a new UID. Over JMAP the capability is
`urn:ietf:params:jmap:mail:snooze`: set the Email property `snoozed` to `{ "until": "<UTCDate>", "moveToMailboxId": "<id>" }` to
snooze, or to `null` to bring the message back. Snooze works in your own account only, not in a shared one. A Sieve script cannot file mail into the Snoozed folder (`fileinto "Snoozed"`, the folder's name or its `\\Snoozed` use). ManageSieve, JMAP and the filter editor in Settings refuse such a script with a reason, and the rule editor does not offer the folder. A script stored earlier that does it keeps the message in the Inbox and writes a line to the log, because mail filed there has no wake time and nothing would wake it.

### Staying signed in

The sign-in forms of the webmail and the admin UI have **Keep me signed in on this device**, ticked by default. The
choice goes with the password, the authentication code and a passkey sign-in alike. The OAuth sign-in and consent pages for
connected apps offer a passkey but have no such box (a passkey sign-in there is not remembered), and a session from `POST /auth/token` is remembered only when its body has `remember: true`: otherwise it follows `idle`
and `absolute`.

| `auth.ini [web]` | default | applies to |
| --- | --- | --- |
| `remember_idle` | `30d` | a ticked session ends after this long unused |
| `remember_absolute` | `180d` | a ticked session ends this long after sign-in, used or not |
| `idle` | `8h` | an unticked session ends after this long unused |
| `absolute` | `30d` | an unticked session ends this long after sign-in, used or not |

What keeps a session alive: use. Each use moves the end to `idle` after the last use, never past `absolute` after
sign-in. The server records a use at most once in a tenth of `idle` or an hour, whichever is shorter. The session cookie of a ticked session has `Max-Age =
remember_absolute`, fixed at sign-in, so the cookie never outlives the server record, and the server record slides.
An unticked session's cookie has no expiry and ends when the browser quits. `expiresAt` in `GET /auth/session` is the
end if the session is not used again.

What ends a session: signing out; `idle` or `absolute` passing; *Sign out everywhere*; a password change (every other
session); disabling or deleting the account; or more than 50 sessions of one kind for the account, which ends the least
recently used. Browser sessions and bearer sessions (`/auth/token`, MCP tool calls) count apart. HTTP Basic, with an app
password or not, never makes a session. Changes to credentials still need a sign-in from the last 5 minutes.

Installs that set `idle` or `absolute` keep them for unticked sessions. To keep people signed in for longer, set the
`remember_*` keys, for example `remember_idle = 90d` and `remember_absolute = 365d`.

Sessions live in the KV store. With `[kv] backend = auto` on an install with the SQL directory (the default) they
survive a restart; `backend = memory` ends every session at a restart and is for tests. A Redis must use
`maxmemory-policy noeviction`. `haraka auth -c <dir> sessions <login>` lists an account's live sessions: id, kind,
remembered or not, created, last used, when each ends if unused and why (`idle` or `absolute`), and the latest end. It
prints no token.

iPhone and iPad: Safari and an app added to the Home Screen keep separate cookies, so each signs in once. Open the
webmail on one host name only (`mail.example.com`, not also its IP address or another alias): a cookie is bound to the
exact name. Safari removes the script-writable data of a site you did not visit for 7 days; the session cookie is set
by the server and is not part of that. A host name that is a CNAME to another domain can have its cookies capped at 7
days by Safari: give the mail host its own address records. The cookie is `SameSite=Strict`, so a link from another
site or app loads the app shell without it; the page's own requests carry it and the user stays signed in.

## Masked addresses

A masked address (Fastmail's name; Apple's is Hide My Email) is a random address that delivers to your Inbox and keeps
your real one private: give `quiet.otter42@example.com` to a shop, and turn it off when it starts sending spam.

- **Webmail**: Settings → Masked addresses makes one, with an optional label and site, and lists them with their state,
  creation and last message. In compose, **From → New masked address** makes one and sends from it. A message that
  came to a masked address shows its label next to its folders. Replying to it picks that address as From.
- **States**: *enabled* delivers to the Inbox. *Disabled* files the mail in Trash, past filters and auto-replies.
  *Deleted* refuses it at RCPT with `550 5.1.1`; the address is never given out again. One made through JMAP starts
  *pending*: its first message enables it, and one without mail is deleted after a day. The webmail, the MCP tools
  and the CLI make enabled ones.
- **Sending**: each pending or enabled masked address is also a JMAP Identity with no name, Reply-To or signature, so a
  reply from it names nothing of the account. The envelope sender is the masked address, no Sender field is added,
  and DKIM signs as its domain. SMTP submission may send from any of the user's masked addresses that is not deleted.
- **Sieve** sees the masked address as the envelope recipient: `envelope :is "to" "quiet.otter42@example.com"`. Each
  copy carries the keyword `$masked.<id>`.
- **Domains**: an address goes on the account's primary domain. A domain's page in the admin UI changes that:
  *every account with an address here* allows it on that domain too; *never* refuses it. An account's page lists its
  masked addresses, and an admin may disable or enable one. Masked addresses need the SQL directory; with routed
  directories, only the fallback's domains have them.
- **Shell**: `npx haraka masked -c <dir> list|create|enable|disable|delete --user <login>`, one line per address.
- **JMAP**: Fastmail's MaskedEmail extension, `https://www.fastmail.com/dev/maskedemail`: `MaskedEmail/get`, `/set`
  and `/changes`. It is implemented from Fastmail's public documentation (https://www.fastmail.com/dev/) only.
  `createdBy` is `Webmail`, `App password`, `API`, `CLI` or the MCP client's name. A user may make 50 an hour
  (`rateLimit` past that). `emailPrefix` must leave room for the digits in a 64-octet local part (RFC 5321
  §4.5.3.1.1), so it is at most 61 characters.
- **MCP**: `masked_email_create`, `masked_email_list` and `masked_email_update`.

## Booking pages

A booking page lets anyone book time with you, as Google Calendar's appointment schedules do: you share
`https://<mail domain>/book/<address>`, a visitor picks a free time and gives a name and an email address, and the booking is
an event in your calendar at once.

- **Webmail**: Settings → Booking pages makes, edits, turns off and deletes pages, copies a page's link, opens it, and
  lists the upcoming bookings. A page has a title, an address (unique in your mail domain), the name visitors see (*Shown as*; default your display name, never your address), a description, a duration and
  how often a start time is offered, weekly hours (several ranges a day) in a time zone, a minimum notice (default 4
  hours) and how many days ahead it books (default 60), buffers before and after a booking, a cap on bookings a day, a
  location (text or a meeting link), the calendar bookings go to (default: your default calendar), and the calendars
  checked for conflicts (default: every calendar that counts for availability), and *Page language*: *Visitor’s language*
  (the default), *English* or *Français (Canada)*. The language sets the page, the confirmation, the invitation and the
  event text the visitor gets, and is kept with each booking. The owner's own notice follows the owner's language
  ([Languages](languages.md)).
- **Domains**: the same address can exist once per mail domain, for different purposes: `harakamail.com/book/meet` and
  `sergeant.org/book/meet` are two pages. A page belongs to the mail domain of its owner's primary address when the
  page is made and stays there if the owner's addresses change later; its link keeps that domain. The visitor's request host picks the page: a
  local mail domain, or a host under one (`mx.sergeant.org`; the longest domain wins). A host under no local mail
  domain answers the same 404 as an unknown page. Links in confirmations and invitations stay on the origin the
  visitor used. The per-page limit counts per domain and address.
- **Free times**: the weekly hours in the page's zone, day by day, so they keep their wall-clock times across DST, minus
  busy time in the checked calendars (recurring events expanded; transparent, cancelled and declined events do not
  count), minus the buffers, the notice and the horizon. The calendar bookings go to is always checked.
- **The visitor** picks a day from a week strip, then a time, in their own time zone (detected, changeable), with no
  sign-in and no tracking. The page, its API and its `.ics` never show your address; only the invitation names you as
  ORGANIZER, which the visitor's calendar replies to.
  The server checks the time again under a lock held per owner, so two visitors never get one slot. The booking is
  confirmed at once: the event has you as ORGANIZER and the visitor as an ATTENDEE who accepted, and the visitor gets
  an iMIP REQUEST like any invitation you send (and within its limits). The confirmation and the invitation carry a
  signed link, `/book/<address>/b/<token>`, where the visitor adds the event to a calendar (`.ics`), moves it (an
  updated REQUEST) or cancels it (a CANCEL; the event leaves your calendar). When the page's address changes or the page is deleted, the old address keeps serving these links (not moving) until the last booking made on it ends, and nobody else can take that address meanwhile. *Email me about bookings* (on for a new page) also mails you
  a notice of each booking, move and cancellation.
- **Abuse**: bookings, moves and cancellations are limited per client address and per page (`jmap.ini [booking]
  per_ip`, `per_page`, `window`), and one email address holds at most `open_per_email` bookings on a page that have not
  ended. The form has a hidden field that only scripts fill. An unknown page, a turned-off page and a page of a refused
  domain all answer the same 404.
- **Admin**: a domain's page in the admin UI has a *Booking pages* switch (on by default) for accounts whose primary
  address is there, and a *Video calls* switch ([below](#video-calls-in-bookings-and-meetings)). `jmap.ini [booking] enabled` turns the feature off for the server; `public_url` sets the origin of
  the links in invitations when visitors reach the server under a name that is not one of its own (default
  `[main] public_url`, else the request's own), and the scheme and port of the pages' URLs in the JMAP session. A visitor on one of the server's own names (a static site's host
  too) gets links on that name.
- **JMAP**: `https://harakamail.com/jmap/booking`: `BookingPage/get`, `/set` and `/changes`, and `Booking/get` for the
  upcoming bookings. `BookingPage.domain` is the page's mail domain, set by the server and read-only. The session capability's `url` is where the user's new pages are served: `<scheme>://<the primary address's mail domain>/book/`; the webmail and MCP link an existing page on its own `domain`, with that scheme and port. Its `videoProvider` is the loaded
  video call provider (`VideoProvider.id`), or null, and its `videoCalls` says whether new meetings of this user get a
  call (a provider is loaded and the domain's *Video calls* switch is on). Pages are kept with the account; the index of
  addresses per domain lives in the key-value service.
- **MCP**: `booking_page_list`, `booking_page_create`, `booking_page_update` and `booking_list`.
- **Video calls**: a page may ask for a video call per booking; [the next section](#video-calls-in-bookings-and-meetings)
  covers it, and the calls of ordinary events.

## Video calls in bookings and meetings

A booking page has a *Video call* switch. With a video call provider loaded, each booking gets a call: the invitation
and the visitor's `.ics` carry the link to join it, and the owner joins as host from Settings → Booking pages.

- **The provider is a plugin** ([`haraka-plugin-jitsi`](https://github.com/haraka/haraka-plugin-jitsi#readme) for Jitsi as a
  Service or your own Jitsi Meet, which also has the setup steps; others later): it provides the `video.provider` service
  through `videoProviderRef` from `haraka` ([writing a plugin](plugins/writing.md#a-service-plugin-video-calls-for-bookings)).
  At most one is loaded per server: a second fails the start, naming both. With none loaded, a page may still be saved
  with video on — the operator may add the plugin later — but its bookings go on without a call, the log says so once
  per page, each such booking counts in `haraka_booking_video_fallbacks_total`, and the admin dashboard counts the
  pages under *N booking pages ask for video calls but no video provider is loaded*.
- **What a booking gets**: the event's `virtualLocations` carry the host link, and its description says
  `Video call: <link>`, so the owner joins as host from the webmail or any CalDAV client. The visitor's confirmation,
  invitation (iMIP, also an update or a cancellation) and `.ics` carry the guest link and never the host's: the server
  swaps it on everything it sends to a guest.
  Moving or cancelling a booking keeps the same links: the room is the provider's business, keyed by the booking's id.
- **The links are this server's**: `/book/<address>/j/<token>` (a guest) and `/book/<address>/h/<token>` (the host).
  The guest link is the visitor's signed booking token; it answers 302 to the provider's room inside
  `[start − 15 min, end + 1 h]`, and a page saying the call is not open yet, or has ended, outside it. The host link
  needs a webmail session as the page's owner: signed out it redirects to sign-in and comes back, signed in as anyone
  else it answers 403 naming the owner. An unknown page, a bad link and a cancelled booking are the same 404 as every
  booking page. A provider that cannot make a room, or cannot join, never fails the booking: the booking goes on
  without a call, and a join link answers 503.
- **The provider's contract**: `meeting(booking)` makes a room and returns the two paths above (core refuses any other
  path, so a provider cannot send a visitor to another origin); `join(booking, role)` returns its URL for someone core
  has already authorised, and never sees a session. No personal data beyond the event's: the visitor's name and
  address stay with the engine. An event's meeting is the same call with the reserved page address `ev` and no page: a
  provider that serves bookings serves meetings unchanged.

### Meetings: video calls on ordinary events

With a provider loaded and the domain's switch on, the webmail's event editor has an *Add video call* checkbox. It is
ticked for a new event with an invitee besides you, unticked without one, and follows the invitees until you tick or
untick it yourself. It is not offered for repeating or all-day events, for events someone else organizes, or when no
provider is loaded or the domain's switch is off.

- **The switch**: a domain's page in the admin UI has *Video calls on new meetings* (on by default). It decides
  whether new events of accounts whose primary address is there get a call; events that have one keep it. The
  directory stores it as `DomainInfo.videoCalls` (SQL directory schema v6, `domains.video_calls`; null: on), the admin
  API as `videoCalls` on the domain.
- **One shared guest link, one host link**: all invitees get the same guest link,
  `/book/ev/j/<token>`; you, the owner of the calendar the event is in, host through `/book/ev/h/<token>`. Your
  stored event carries the host link (`virtualLocations.video`, and `Video call: <link>` in the description, as for a
  booking); everything the server sends to invitees (the invitation, an update, a cancellation) carries the guest
  link and never the host's, the same swap bookings get. The links follow the origin rules of booking links.
- **Windows and routes**: the guest link answers 302 to the provider's room from 15 minutes before the event's current
  start to an hour after its current end, so moving the event moves the window and keeps the link. The host link
  answers as a booking's does: sign-in redirect when signed out, 403 for another user, 302 for you at any time. The
  token names your account and the event's UID and is signed with the server's booking key, so it opens that event
  only. Deleting the event, unticking the video call, making the event repeat or cancelling it makes both links the
  same 404 as an unknown link; ticking it again makes a new link.
- **JMAP**: `CalendarEvent/set` takes `harakamail.com:video` (`true` adds the call, `false` drops it; never stored),
  and `CalendarEvent/get` returns `true` for an event that has one. A new event without the property gets a call
  when it has an invitee besides its organizer and the user's domain allows it; asking for one that is not available,
  or on a repeating event or one someone else organizes, fails with `invalidProperties`. A provider that cannot make
  a room never fails the event: it is saved without a call and the log says why. CalDAV writes get no call.
- **The webmail** shows *Join video call* in the event's editor and popover, and on an invitation a message carries.
- **MCP**: `calendar_create_event` takes `video`.

## Serve a website from Haraka

The HTTPS listener also serves a static website: the output of `nuxt generate`, Hugo, or plain HTML. Point
`http.ini [static] root` at the directory:

```ini
; config/http.ini
[main]
host = 0.0.0.0
port = 443
tls = true

[static]
root = /srv/site/current
hosts = example.com, www.example.com
canonical_host = example.com
```

- The site answers `/` and every path no other mount claims. `/webmail`, `/admin`, `/api/v1`, `/jmap`, `/dav` and
  `/.well-known/…` keep their own paths.
- With `hosts`, only those names get the site, and `www.example.com` redirects to `example.com`. The mail host keeps
  its redirect from `/` to `/webmail/`. Without `hosts`, every name gets the site.
- The names need DNS records pointing at this server, and a certificate. With `[acme]` on, order one:
  `POST /api/v1/onboard/certificates` with `{"names": ["example.com", "www.example.com"]}`.
- `/guides/dns` serves `guides/dns`, `guides/dns/index.html` or `guides/dns.html`. A missing page gets the site's
  `404.html` with status 404.
- Files under `/_nuxt/` (except `/_nuxt/builds/`) are cached for a year as immutable; set `immutable` for other
  hashed paths. Everything else is cached for `max_age` (1 minute).
- Build `.br` and `.gz` copies beside the files (Nuxt: `nitro.compressPublicAssets`); Haraka sends the one the browser
  accepts. Without them, text over 1 KB is compressed per request.
- The default `csp` suits a Nuxt site with no third-party origins. Add origins your pages load from.
- Requests show in the access log (`http.ini access_log`) and in `haraka_http_requests_total` with `mount="/"`.
- Port 80 redirects to https (301, same host and path, `canonical_host` applied) and still answers ACME HTTP-01
  challenges. `http.ini [redirect] enabled = false` turns it off; `port` moves it. It replaces `onboard.ini [acme]
listen`, which is then unused.

Deploy a new release by swapping a symlink with a rename, so no request sees a half-copied site and no reload is
needed:

```sh
rsync -a .output/public/ /srv/site/releases/$SHA/
ln -s releases/$SHA /srv/site/current.new && mv -T /srv/site/current.new /srv/site/current
```

A change to `[static]` takes effect when `http.ini` is saved, or on SIGHUP.

## Filters

Filters are Sieve scripts (RFC 5228). Edit them in the webmail, or with any ManageSieve client on port 4190.
`fileinto`, `vacation`, `redirect`, `reject`, `imap4flags` and most RFC extensions work. A vacation reply goes once per
sender per period.

## Bounces and auto-replies

Mail from the internet can carry a forged envelope sender. Haraka sends nothing to that sender after accepting the
message unless the sender was verified: an authenticated or trusted client, an SPF `pass`, or a passing DKIM
signature of the sender's domain (or a parent domain). Enable the `spf` and `dkim` checks in `config/plugins`;
without them no internet sender counts as verified.

- Refused before the 250: unknown and disabled mailboxes and full mailboxes at RCPT; a one-recipient message that does
  not fit the quota or that the recipient's filter rejects, at the end of DATA.
- Not sent to an unverified sender: bounces and delay notices, vacation replies, and bounces of forwarded mail (SRS
  addresses). Each skipped bounce is logged with its queue id. Success notices (`NOTIFY=SUCCESS`) are never sent to an
  unverified sender, and bounces to one carry only the headers.
- `outbound.ini [dsn] unverified = send` sends bounces, delay notices, vacation replies and SRS bounces to unverified
  senders again (headers only).

## AI assistants (MCP)

Assistants such as Claude, VS Code or Cursor connect to `https://<mail host>/mcp` and, after you allow them in the
browser, read and organise mail, calendars, contacts and filters as you. Sending needs its own permission. Setup per
client, permissions and how to disconnect: [AI assistants](ai-assistants.md).

## Milters, policy servers and scanners

`haraka/external` connects Haraka to filters that run outside it. Add the plugin name to `config/plugins` and a
section to `config/external.ini`; the [haraka package README](../../packages/kernel/haraka/README.md) lists every key.

- **Milter** (Rspamd, OpenDKIM, clamav-milter, …): `milter` in `config/plugins`, then
  `[milter.rspamd]` with `socket = inet:127.0.0.1:11332`. A dead milter tempfails mail unless `on_error = continue`.
- **Policy server** (postgrey, policyd-spf, …): `policy`, then `[policy.postgrey]` with `socket = unix:/run/postgrey.sock`
  (checked at RCPT; `stage = mail` or `data` for the other points).
- **MTA Hooks scanner** (HTTP/JSON, draft-degennaro-mta-hooks-02): `mtahooks`, then `[mtahooks.<label>]` with
  `discovery = https://…/.well-known/mta-hooks` and `token = …`, `socket = unix:/…` for a local scanner, or
  `command = node /opt/scanner/index.js` to have Haraka run it under Node's permission model. Each `grant[] = /path`
  line allows one kind of change; without `relax` a scanner can only make a verdict stricter.

## Admin

The admin UI also shows the queue (retry, release a quarantined item, delete) and the bulk queue (suspend, resume), bans, certificates and server health. It comes in English and
Canadian French: **My account → Language** ([Languages](languages.md)). The same actions are
on the HTTP API under `/api/v1` (operator credentials); a plugin or a service can add routes ([Extending the API](plugins/extending-the-api.md)). Repeated failed logins ban the client IP for a while
(`ban.ini`); unban under Bans.

The queue, health and explain routes take `Authorization: Bearer <token>`. The token is `http.ini [admin] token`, or
when that is empty, the one the server writes to `<install dir>/data/admin.token` at the first start with `http.ini
[main] enabled` (readable only by the server's user). The `haraka` CLI reads it; scripts on the server can too. No address is trusted without a token, not
even localhost: a reverse proxy on the same host makes every visitor look local. Delete the file and restart to
change it. A token in `<install dir>/admin.token` (4.0.0-alpha.16 and earlier) moves to `data/` at the next start. The
server must be able to write `data/`; the install dir itself may belong to another user (a container image).

Behind a reverse proxy, set `http.ini [main] trusted_proxies` to the proxy's address (and `proxy_header = forwarded`
if it sends RFC 7239 `Forwarded`); otherwise bans and rate limits see every visitor as the proxy.

"Sign out everywhere" (see [Staying signed in](#staying-signed-in)) ends every web session, OAuth grant and app password of an account: in webmail Settings, in the
admin UI (My account, or an account's page for operators), or `haraka auth -c <dir> user sign-out-everywhere <login>`.
A password change does the same except for the current session and app passwords; its form has an unchecked "Also
revoke app passwords (sign out mail apps)" box (`user passwd --revoke-app-passwords` on the CLI).

## Durability (fsync)

By default Haraka v4 syncs mail to disk before it answers `250`: the queue file (`queue.ini [main] fsync`) and, for
local mailboxes, the account file, the blob and the blob catalog (`store.ini [main] fsync`). Both default to `true`.

Setting either to `false` trades durability for throughput (on Linux, several times the messages per second on
network storage):

| setting                          | what is no longer synced                                                                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queue.ini [main] fsync = false` | each queue file and the queue directory, before `250` and when a delivery is recorded                                                                                                                                     |
| `store.ini [main] fsync = false` | store-sqlite account files (`synchronous = OFF`), blob-fs blobs and directories, blob-pack segments, new-segment directory entries and the catalog (`synchronous = OFF`); applies to the SQLite, fs and pack drivers only |

- **Process crash** (Haraka killed, out of memory, a bug): nothing is lost. The data is in the operating system's
  cache and reaches the disk later.
- **Power loss, kernel crash, a VM stopped hard**: mail accepted in the last seconds can be lost, after the sender was
  told `250`. Senders do not retry it. A store file can also need SQLite's recovery at the next start.

The server logs one warning at start for each setting that is off. The directory (`auth.ini`), the FTS5 index and
maintenance (recovery, compaction) always sync.

### Direct local delivery (`deliver.ini [main] direct_local`)

With `direct_local = true` in `deliver.ini [main]` (default `false`), non-relaying SMTP mail whose accepted recipients
are all local is delivered straight to the mail store at end of DATA instead of writing a queue file first. SMTP returns
`250` only after the store commits durably (honouring `store.ini [main] fsync`), eliminates queue fsyncs and queue drain
backlog, and enforces quota and Sieve refusals synchronously. Transient store errors, deferrals, mixed local/remote
messages, and `NOTIFY=SUCCESS` fall back automatically to the queue so no message is lost or double-delivered.
It uses less CPU and memory per message. With `fsync` on, each session waits for its own synced commit, so on Linux
it accepts fewer messages per second than the queue path ([benchmarks](../BENCHMARKS.md)); with `fsync = false` it is faster.

## Backups

`haraka backup` copies the install to a destination; `haraka restore` puts it back. Both run as the user that owns the
data, and `-c <dir>` names the install root (the directory that holds `config/`), as for the other commands.

```sh
haraka backup /mnt/backups/haraka        # one backup now
haraka backup s3://my-bucket/haraka      # to a bucket
haraka backup --list /mnt/backups/haraka # the dated sets there
haraka restore /mnt/backups/haraka       # the latest set, into an install with empty directories
haraka restore /mnt/backups/haraka --set 2026-12-01
```

The destination is a directory, or `s3://bucket/prefix`; the bucket and prefix come from the URL, the rest from `store.ini
[s3]` (`endpoint`, `region`, `force_path_style`). The keys come from the first of these that has them:

1. `store.ini [s3]` `access_key_id` and `secret_access_key` (`session_token`).
2. The environment: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (`AWS_SESSION_TOKEN`).
3. The role of the EC2 instance, through IMDSv2 (`AWS_EC2_METADATA_SERVICE_ENDPOINT` moves the metadata service). The
   keys are kept until five minutes before they expire, and fetched again when S3 refuses them as expired. Set `[s3]
   region` to the region of the bucket.

A backup holds the install's secrets: the DKIM keys, the TLS keys and `auth.ini`'s secret key. The command creates
directories `0700` and files `0600`. Keep the destination private; encryption at rest is the destination's job (S3
server-side encryption, an encrypted volume).

#### An append-only role

A backup only lists and puts: it never reads or deletes at the destination. A role that may do nothing else keeps a
compromised server from reading or wiping its backups:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::my-bucket" },
    { "Effect": "Allow", "Action": ["s3:PutObject", "s3:AbortMultipartUpload"], "Resource": "arn:aws:s3:::my-bucket/haraka/*" }
  ]
}
```

Set `keep = 0` (below), since deleting old sets needs `s3:DeleteObject`, and expire them with a lifecycle rule on
`haraka/daily/`, never on `haraka/blobs-pack/`. `haraka backup --list` needs `s3:ListBucket` only. A restore needs
`s3:GetObject`: run it where you have keys that may read.

### Schedule

`config/backup.ini` runs the backup inside the server, like the blob garbage collection:

```ini
[backup]
dest = s3://my-bucket/haraka
interval = 24h
keep = 14
alert_after = 36h
```

An empty `dest` turns the schedule off; `haraka backup <dest>` still works. A successful run keeps the newest `keep`
daily sets and deletes the older ones; `keep = 0` deletes nothing. When the destination refuses deletes and `keep` is
above 0, the run fails after `latest.txt` landed, with a message that names the way out. A failed run, or no success for `alert_after`, mails the operators once, again
at most once a day while it fails, and once more when a run succeeds. The Dashboard of the admin UI and
`GET /api/v1/store/maintenance` show the last run and its error. [All keys](../reference/generated/config.md).

### What is copied

Each store has a backup contributor that knows how to copy it consistently. The command runs them in three phases:

1. Databases: every SQLite database through SQLite's online backup, never a plain `cp` of a live file. These are the
   account databases (mail, calendars, contacts, files, quota counters), `sharing.sqlite` (rebuildable with `haraka
   store verify --repair`), the directory (users, domains, aliases), lists, the suppression list and bulk-inject's
   tokens, whichever exist.
2. Blobs: the blob pack (`data/blobs-pack/`) or the fs store, after the databases, so every blob a database copy names
   is in the copy; extra blobs are harmless. The pack index and the search index are not copied: a restore rebuilds
   the first, and the server the second.
3. Files: `queue/`, `config/`, the retention archive directory, and the rest of `data/` (`booking.key`,
   `image-proxy.key`, `vapid.json`, `admin.token`).

The blob garbage collection could delete a blob that an older database copy still names, so the command holds it off
from before the first database copy until the last blob is copied. A collection that is running finishes first, and
one that comes due meanwhile runs at its next tick. This covers `haraka store gc` and the server's schedule in every
process of the install.

After copying, each database copy is opened and checked (`PRAGMA integrity_check`) and the size of every object at
the destination is compared. The command prints a summary and exits non-zero on any failure.

### What the destination holds

```text
blobs-pack/segments/0000000001.seg   blob segments, shared by every set
daily/2026-12-01/manifest.json       the contributors and what each wrote
daily/2026-12-01/<contributor>/...   databases, queue, config and keys, as plain files
latest.txt                           the newest complete set, written last
```

Sealed pack segments never change, so a segment already at the destination is not sent again; the segment the server
is still appending to is sent again when its size differs. Compaction rewrites live blobs into new segments and
deletes old ones, and the next run sends the new ones; retention never deletes a segment, so the area only grows.
A second run on the same day writes that day's set again: it first points `latest.txt` at the previous complete set
(an empty file when there is none) and puts an incomplete marker as `manifest.json`, then overwrites the objects it
writes and replaces the manifest last. Objects of the earlier run that it does not write again stay; a restore reads
only what the manifest names. Dates are UTC. A set whose manifest is the marker, or missing, is not finished: `--list`
prints `no manifest (unfinished, or not made by haraka backup)` for it (also for a set an old script wrote), and `restore` refuses it.

A backup refuses to start when the config selects a store no contributor covers (`postgres has no backup contributor:
install or enable one, or back it up yourself and set [backup] skip = postgres`). A name in `skip` is backed up by you,
and the manifest records it. A plugin adds a contributor for its own store: [Backing up what a plugin
stores](plugins/writing.md#backing-up-what-a-plugin-stores).

### Restore

1. Install `haraka`, `haraka-suite` and every plugin whose contributor the set names, and stop the server. The restore
   reads which plugins to load from the config of the set.
2. Put the same paths in place: config files hold absolute paths (`store.ini`, `queue.ini`), and a restore writes each
   file to the path the backup read it from.
3. `haraka restore <dest> -c <root>`. It refuses, and changes nothing, when a target directory is not empty. It
   rebuilds the blob pack index, checks every restored database and prints the problems it finds.
4. Start the server and run `haraka store verify`.

`haraka store export <login>` writes mail, calendars and contacts only; it is not a backup.

## Cluster

Several Haraka nodes can serve the same mailboxes. They share one PostgreSQL database (mail store, search index,
change notifications, directory) and one S3-compatible bucket (message bodies). Mail delivered on one node shows up at
once in IMAP IDLE, JMAP push and the webmail on every other node. Put the nodes behind a TCP load balancer or list them
all as MX hosts.

`config/store.ini` on every node:

```ini
[main]
driver = postgres
blob = s3
search = postgres
notifier = postgres

[postgres]
url = postgres://haraka:secret@db.internal:5432/mail
; schema = haraka_store
; pool_max = 10

[search]
; schema = haraka_search
; ranking = bm25        ; needs the pg_textsearch extension; default tsvector

[s3]
endpoint = https://s3.eu-west-1.amazonaws.com
region = eu-west-1
bucket = example-mail
prefix = blobs/
access_key_id = AKIA...
secret_access_key = ...
; force_path_style = true   ; MinIO, Garage and most non-AWS servers
```

`config/auth.ini` on every node, so all nodes see the same users and web sessions:

```ini
[directory]
backend = postgres
url = postgres://haraka:secret@db.internal:5432/mail
```

Secrets can come from the environment instead: `url = ${env:DATABASE_URL}`, or override any key with
`HARAKA_STORE__POSTGRES__URL`, `HARAKA_STORE__S3__SECRET_ACCESS_KEY` and so on.

- Each node creates or upgrades the database schemas at start; nodes may start together.
- Automated outbound backoff (a provider's `421` slowing one node's IPs) reaches every node with `outbound.ini
[shaping] backend = postgres` (or `redis`, for Redis or Valkey) and the same `url` on each.
- Each node keeps its own `queue/` and delivers the mail it accepted. The built-in [backup](#backups) covers the SQLite
  and fs or pack stores. Back up the database with `pg_dump` and the bucket with bucket versioning, and set
  `backup.ini [backup] skip = postgres, s3` for the backup of `queue/` and `config/`.
- Web sessions and ban counters live in the Postgres directory (`auth.ini [kv] backend = auto`); Redis/Valkey is
  optional.
- The blob garbage collection runs once per install, on whichever node's first process claims it (`store.ini [gc]
  interval`); `haraka store gc` runs it by hand.

## Migrating from another server

Copy mailboxes with imapsync, contacts and calendars over CardDAV/CalDAV, and Sieve filters over ManageSieve, without
the users' passwords: [Moving from Dovecot and Postfix](migrating.md).

## Upgrading from Haraka v3

The full upgrade guide is [v3 to v4: every change](../../packages/kernel/haraka/v3-to-v4.md). In short:

- v3 plugins run unchanged through the legacy layer: list them in `config/plugins` as before.
- A plugin that throws or rejects now gives a temporary failure (`451`/`421`), so mail is retried, not lost. Set
  `on_error = continue` for a plugin to keep v3's behaviour.
- Stricter SMTP: commands sent before the end-of-DATA reply get `503`; a bare LF line ending gets
  `500`; a second `MAIL` in a transaction gets `503`; unknown MAIL/RCPT parameters get `555`.
- Config: one `.ini` per service (`smtp.ini`, `imap.ini`, `jmap.ini`, `auth.ini`, `store.ini`, `outbound.ini`, …),
  checked against a schema at start; a key no schema defines is a warning at start. `haraka config check -c <dir>`
  reports both as errors. Any key can be overridden with
  `HARAKA_<FILE>__<SECTION>__<KEY>`. Services start in the order of `config/services`.
- The v3 queue directory is read and delivered in place.

Open questions about v4 are in [Open questions](../OPEN-QUESTIONS.md).
