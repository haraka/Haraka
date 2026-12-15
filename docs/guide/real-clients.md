# Testing with real clients

macOS and iOS Mail, Calendar and Contacts are checked. Thunderbird (desktop and Android), K-9 and DAVx⁵ are left to
the community: report results with the checklist below in a GitHub issue.

v4 doesn't offer Apple's `XAPPLEPUSHSERVICE`: it needs a Mail push certificate that only macOS Server issued. iOS Mail
still gets new mail at once while it's open (IMAP IDLE); in the background it fetches on its schedule.

`examples/clients` runs the whole suite for real mail, calendar and contacts clients on your devices over Tailscale:
Apple Mail, Calendar and Contacts (macOS and iOS), Thunderbird, DAVx⁵ and Thunderbird for Android / K-9.

## Start

Needs: Tailscale connected on this Mac and on each device, HTTPS Certificates on (admin console → DNS), Docker.

Tell the example this Mac's Tailscale name and addresses, in the environment or in `examples/clients/local.env`
(ignored by git; the environment wins):

```sh
tailscale status --json   # Self.DNSName without the trailing dot: yourmac.tailnet.ts.net
tailscale ip              # 100.x.y.z and fd7a:115c:a1e0::…
cat > examples/clients/local.env <<'EOF'
HARAKA_CLIENTS_HOST=yourmac.tailnet.ts.net
HARAKA_CLIENTS_ADDRS=100.x.y.z,fd7a:115c:a1e0::…
EOF
```

Without them `npm run dev:clients -- --tailnet` stops and, when Tailscale answers, prints these two lines with this Mac's values.
`tailscale cert` issues the certificate for `HARAKA_CLIENTS_HOST`. The tracked config in `examples/clients/config`
holds the placeholders `yourmac.tailnet.ts.net` and `100.64.0.1,fd7a:115c:a1e0::1`; each start writes it to
`.work/clients/config` with the real values, so edit `examples/clients/config` and restart.

```sh
npm run dev:clients -- --tailnet         # Ctrl-C stops the server; Mailpit keeps running
node examples/clients/check.ts --tailnet # in a second terminal: 11 end-to-end checks against the running server
```

The script checks that Tailscale is up with that name and those addresses, runs `tailscale cert` into
`.work/clients/tls/`, starts Mailpit (`docker` container `c-clients-mailpit`), starts the server, creates the shared
`support@` account and some sample mail, events and contacts on the first start, and prints the URLs below.

- Reset everything: stop, `rm -rf .work/clients/{accounts,blobs-pack,search,queue,dkim} .work/clients/*.sqlite*`, start.
- Remove Mailpit: `docker rm -f c-clients-mailpit`.
- Without `--tailnet`, `npm run dev:clients` binds loopback with a certificate for the placeholder name and
  `localhost`, issued by a local CA in `.work/clients-local/tls/ca.crt`, and needs neither variable (for the scripted
  checks only: `node examples/clients/check.ts`, which trusts that CA). A browser on this Mac trusts it once
  `ca.crt` is added to the keychain; the CA key is not kept, so the CA vouches for that one certificate only.

### Ports

macOS lets an unprivileged process bind ports below 1024 only on the wildcard address, and this config must not listen
on every interface. Every listener therefore binds this Mac's Tailscale addresses (`HARAKA_CLIENTS_ADDRS`) on a 58xxx
port. The Apple profile and Thunderbird's autoconfig file carry these ports.

**iOS Mail needs IMAPS on 993.** iOS 27.2.1 Mail verifies an account on another implicit-TLS port (login, ID, close),
but its sync connections to that port open TCP and never send a TLS ClientHello. Dovecot on a non-standard port gets
the same. The log shows `TLS handshake timeout: the client sent nothing …` for every phone connection. Turn on the
standard ports (a pf redirect on the Tailscale addresses and loopback, needs sudo), then restart and reinstall the
profile:

```sh
examples/clients/standard-ports.sh on      # 993 465 587 995 4190 443 → 58993 58465 58587 58995 58190 58443
npm run dev:clients -- --tailnet           # now hands out 993/465/587/995 in the profile and autoconfig
examples/clients/standard-ports.sh off     # undo; status shows the rules
```

The web URLs stay on 58443. On this Mac itself (its own traffic to its Tailscale address passes through the Tailscale
interface) a direct connection to a redirected port such as 58993 times out while pf is on, and 993 works: set up the
Mac's own clients from a profile downloaded after `on`. `standard-ports.sh test` lists what this Mac can reach.

| Service                                              | Host                     | Port             | Security              |
| ---------------------------------------------------- | ------------------------ | ---------------- | --------------------- |
| IMAP                                                 | `yourmac.tailnet.ts.net` | 58993            | SSL/TLS               |
| SMTP                                                 | same                     | 58465 (or 58587) | SSL/TLS (or STARTTLS) |
| POP3                                                 | same                     | 58995            | SSL/TLS               |
| ManageSieve                                          | same                     | 58190            | STARTTLS              |
| HTTPS: webmail, admin, JMAP, CalDAV/CardDAV, profile | same                     | 58443            | TLS                   |
| Inbound MX (inject "internet" mail)                  | 127.0.0.1                | 58025            | STARTTLS optional     |
| Mailpit SMTP / UI                                    | 127.0.0.1                | 58525 / 58825    |                       |

Logins are the full address with the normal password. Plaintext PLAIN/LOGIN is offered only inside TLS.

### Accounts

The first start generates the passwords into `.work/clients/logins.json` (`.work/clients-local/` without
`--tailnet`), and each start prints them.

| Login                | Notes                                                                                          |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `alice@suite.test`   | alias `postmaster@suite.test`; 2 events, 2 contacts, 2 messages at first start                 |
| `bob@suite.test`     |                                                                                                |
| `support@suite.test` | shared, no password: alice and bob through the `helpdesk@` group: read, write, delete, send as |
| `admin@suite.test`   | operator, for `https://yourmac.tailnet.ts.net:58443/admin/`                                    |

Mail to any other domain goes to Mailpit (<http://127.0.0.1:58825/>). Simulate mail from outside:
`swaks --server 127.0.0.1:58025 --from carol@example.test --to alice@suite.test`.
Pick a sender domain without a DMARC reject policy: `example.org` and `example.com` publish `p=reject`, so the MX
refuses mail claiming to be from them (550 5.7.1).

### Logs

Everything is in `.work/clients/haraka.log` (and the terminal), one line per command or request, each with a
timestamp and the connection id in the second bracket:

```
2026-…Z [INFO] [8839642F-…] [imap] SELECT tag=c OK ms=0.4
2026-…Z [INFO] [37B270BE-…] [http] PROPFIND /dav/calendars/a…/default/ 207 ms=0.9 user="alice@suite.test" ip=100.x.y.z
2026-…Z [NOTICE] [72350514-…] [smtp] message mid=<…> size=549 rcpts=1/0/0 from=<bob@suite.test> queued
```

- Follow one client: `grep <connection id> .work/clients/haraka.log`. Find its connections: `grep 'ip=100.x.y.z'`
  (each device has its own Tailscale address).
- Logins: `grep 'auth ' …` (`auth failed … reason=` says why).
- IMAP: `[imap] <COMMAND> tag=… OK|NO|BAD`. A `NO`/`BAD` is the first thing to look at.
- SMTP and delivery: `[smtp]` (session), `[queue]`, `[deliver]` (stored in which folder, Sieve), `[outbound]` (to
  Mailpit). Transactions carry `<conn>.<n>` ids.
- CalDAV/CardDAV/JMAP: `[http] <METHOD> <path> <status>`; a 4xx/5xx on PUT or REPORT is the usual suspect.
- Raw protocol lines: set `level=protocol` in `examples/clients/config/log.ini` and restart.

## Client setup

### iPhone (Mail, Calendar, Contacts)

1. In Safari open `https://yourmac.tailnet.ts.net:58443/mobileconfig?email=alice@suite.test`, allow the download.
2. Settings → Profile Downloaded → Install. The profile is signed with the Tailscale HTTPS certificate ("Signed by"
   its name; "Verified" before iOS 18). Enter alice's password when asked (mail, CalDAV, CardDAV).
3. Look for: a "Haraka v4 (clients)" mail account, a Calendar account with "Calendar", a Contacts account with
   "Contacts" and alice's two sample events and contacts.
4. Fails: `grep 'mobileconfig' …` for the download; `auth failed` for a wrong password; for "Cannot verify
   server identity" check the certificate is the Tailscale one (`.work/clients/tls/`).

**iPhone Mail spins and the log shows only `TLS handshake timeout: the client sent nothing`** for the phone's
address: the account uses a non-standard IMAPS port. Turn on the standard ports (above), restart `dev:clients`, delete
the account (Settings → Apps → Mail → Mail Accounts) and reinstall the profile. A verification session that logs in,
sends ID and closes is normal: iOS checks the account that way.

### Mac (Apple Mail, Calendar, Contacts)

Same profile: open the URL in Safari, then System Settings → Privacy & Security → Profiles (or "Profile Downloaded"
at the top of System Settings) → Install. Use bob's profile on one device if you want both users side by side.

### Thunderbird (desktop)

1. Account Setup: name, `alice@suite.test`, password → Configure manually. IMAP `yourmac.tailnet.ts.net` 58993 SSL/TLS, Normal
   password; SMTP `yourmac.tailnet.ts.net` 58465 SSL/TLS; username `alice@suite.test`. Re-test, Done.
   (Autoconfig cannot be found from the address: `suite.test` does not resolve. The file is at
   `https://yourmac.tailnet.ts.net:58443/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=alice@suite.test`.)
2. Calendar: New Calendar → On the Network → username `alice@suite.test`, location `https://yourmac.tailnet.ts.net:58443/dav/` → Find
   Calendars.
3. Address book: New CardDAV Address Book → username, URL `https://yourmac.tailnet.ts.net:58443/dav/`.

### Android: DAVx⁵ (calendars, contacts)

1. - → Login with URL and user name: base URL `https://yourmac.tailnet.ts.net:58443/dav/`, user `alice@suite.test`, password.
2. Contact group method: "Groups are separate vCards" (the Apple style).
3. Tick "Calendar" and "Contacts" (the read-only "Directory" book is optional), sync. They appear in the phone's
   calendar and contacts apps.

### Android: Thunderbird for Android / K-9 Mail

Add account → manual setup: IMAP `yourmac.tailnet.ts.net` 58993 SSL/TLS, Normal password, username `alice@suite.test`; SMTP 58465
SSL/TLS, same login. Push: Settings → folders → push for Inbox (uses IDLE).

## Checklist

Verified on 2026-12-01: macOS and iOS Mail, Calendar and Contacts, and the webmail. Thunderbird (desktop and
Android), K-9 and DAVx⁵ have not been run against this setup yet; reports welcome.

Do each mail item in every mail client you set up; do the calendar and contacts items in Apple Calendar/Contacts,
DAVx⁵ and the webmail. "Look for" is what success looks like; "logs" is where a failure shows.

### Mail

| #   | Do                                                                                           | Look for                                                                                               | Logs                                                          |
| --- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| M1  | Send alice → bob                                                                             | Arrives in bob's Inbox on all his clients; in alice's Sent                                             | `[smtp] message … queued`, `[deliver] bob@suite.test: stored` |
| M2  | Receive from outside (`swaks` above)                                                         | In alice's Inbox, with an Authentication-Results header                                                | `[smtp]` on 127.0.0.1:58025                                   |
| M3  | Reply to bob's "Welcome" mail, and to Carol (external)                                       | bob gets the reply threaded; Carol's reply appears in Mailpit                                          | `[outbound] … delivered` to 127.0.0.1:58525                   |
| M4  | Attachments: send a photo/PDF; open notes.txt from "Welcome"                                 | Attachment arrives intact and opens                                                                    | `[smtp] message … size=`                                      |
| M5  | Flags: mark read/unread, flag; check on another client                                       | The state follows within seconds                                                                       | `[imap] STORE tag=… OK`                                       |
| M6  | Move to a new folder; create, rename, delete a folder                                        | Same on every client                                                                                   | `[imap] MOVE`/`CREATE`/`RENAME`                               |
| M7  | Delete, then empty Trash                                                                     | Message gone everywhere                                                                                | `[imap] EXPUNGE` / `UID EXPUNGE`                              |
| M8  | Search (subject, sender, body word)                                                          | Server-side results (iOS "Searching on server")                                                        | `[imap] SEARCH tag=… OK ms=` (look for slow ones)             |
| M9  | IDLE push: leave a client open, send it mail                                                 | Appears within ~2 s without refresh (iOS Mail: Push is not offered to third-party servers; it fetches) | `[imap] IDLE tag=… OK` when the client leaves idle            |
| M10 | Webmail → Settings → vacation response: on; send alice mail from bob                         | bob gets one auto-reply, the second mail gets none                                                     | `[deliver]`, `vacation`                                       |
| M11 | Webmail → Settings → Filters: "subject contains invoice → folder Invoices"; send such a mail | Lands in Invoices                                                                                      | `[deliver] stored in Invoices`                                |
| M12 | ManageSieve (Thunderbird Sieve add-on or `sieve-connect`) on 58190                           | Lists the script the webmail wrote                                                                     | `[managesieve]`                                               |

### Calendar

| #   | Do                                                               | Look for                                            | Logs                                                   |
| --- | ---------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------ |
| C1  | Create an event on the phone                                     | Shows on the Mac and in the webmail calendar        | `[http] PUT /dav/calendars/… 201`                      |
| C2  | Recurring: weekly event; the seeded "Team standup" (Mon/Wed/Fri) | Occurrences everywhere, same times (time zones)     | `REPORT … 207`                                         |
| C3  | Edit one occurrence (move one standup)                           | Only that day moves, on every client                | `PUT … 204` with the same file                         |
| C4  | Invite bob to an event as alice                                  | Invitation in bob's calendar (and Inbox in webmail) | `[http] PUT … 201`, scheduling lines                   |
| C5  | bob accepts (iOS/Mac/webmail)                                    | alice's event shows bob as accepted                 | `PUT /dav/calendars/<bob>/…` then alice's copy updates |
| C6  | Invite an outside address                                        | An iMIP mail with an .ics in Mailpit                | `[outbound]`                                           |
| C7  | Alarms: the seeded "Dentist" has a 30-min alert; add one         | Notification fires on the device                    | (device-side; check the VALARM is in the PUT)          |
| C8  | Delete an event                                                  | Gone everywhere                                     | `DELETE … 204`                                         |

### Contacts

| #   | Do                                                                           | Look for                                  | Logs                                       |
| --- | ---------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------ |
| K1  | Create a contact                                                             | Appears on other clients and the webmail  | `PUT /dav/addressbooks/… 201`              |
| K2  | Edit (phone, address)                                                        | Change syncs                              | `PUT … 204`                                |
| K3  | Add a photo                                                                  | Photo syncs both ways                     | `PUT` size in `ms=`; a 413 means too large |
| K4  | Groups: create a group (Mac Contacts / DAVx⁵ "separate vCards"), add members | Group and members sync                    | `PUT` of the group card                    |
| K5  | Directory book                                                               | Read-only "Directory" lists alice and bob | `PROPFIND …/directory/`                    |

### Sharing

| #   | Do                                                                                                                        | Look for                                                                                                 | Logs                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| S1  | Webmail as alice: folder → Share → bob, read                                                                              | bob: webmail sidebar under Alice; IMAP `Other Users/alice@suite.test/<folder>` (subscribe in the client) | `[http] POST /jmap…`, bob's `[imap] LIST`                                 |
| S2  | bob tries to delete or move a message there                                                                               | Refused ("permission" / no delete button)                                                                | `[imap] … NO [NOPERM]`                                                    |
| S3  | alice shares her calendar with bob, read only                                                                             | bob sees it (webmail; Apple Calendar via Delegation/shared list; DAVx⁵ after refresh) and cannot edit    | `PROPFIND /dav/calendars/<alice>/` by bob                                 |
| S4  | Delegation: webmail Settings → Delegation, give bob "send on behalf"                                                      | bob's From picker offers alice; recipient sees "bob on behalf of alice"                                  | `[smtp]` sender check (550 5.7.1 if refused)                              |
| S5  | support@: in the webmail sidebar Support → Manage → show Inbox; in IMAP clients `Shared Folders/support@suite.test/INBOX` | Carol's "printer" mail; send from support@ (From picker / IMAP client identity)                          | `[deliver] support@suite.test: stored`; send as: From support@, no Sender |

Report a failure with the item number, the client and the connection id from the log.
