# Migrating mailboxes into Haraka v4

Copy each user's mail from the old IMAP server with [imapsync](https://imapsync.lamiral.info/), without knowing the
users' new passwords: the operator logs in to Haraka *as* each user (SASL PLAIN authzid, RFC 4616). The imapsync,
sieve-connect, vdirsyncer and curl commands below were run between two Haraka v4 installs (imapsync 2.326 from the
Docker image `gilleslamiral/imapsync`).

## Prerequisites

- Haraka v4 installed and reachable on IMAPS (993) and ManageSieve (4190), with the domains added
  ([Domains and users](README.md#domains-and-users)). Keep MX on the old server for now.
- imapsync on a machine that reaches both servers: a package (`brew install imapsync`, `apt install imapsync`) or
  `docker run --rm gilleslamiral/imapsync imapsync …`.
- For each user, a login to the old server: the user's password, an app password, or an admin login the old server
  accepts with an authzid (Dovecot master users: `--authuser1 master --password1 … --authmech1 PLAIN`).
- An operator login on Haraka. If it has TOTP, use an app password with the `imap` and `sieve` scopes.

## Create the accounts

Haraka stores scrypt hashes only. It cannot import password hashes from another server (bcrypt `$2y$`,
`$5$`/`$6$` crypt, argon2, Dovecot `{SHA512-CRYPT}`, `{BLF-CRYPT}`, `{ARGON2ID}`, `{SSHA512}`), so each account gets a
new password. Create the accounts without one, migrate, and set or hand out passwords at cutover. Users whose
passwords live in LDAP keep them with `auth.ini [directory] backend = ldap`.

The commands run as the server's user (`haraka` in [A mail server in 15 minutes](start/mail-server.md#install)).

```sh
sudo -u haraka haraka-suite auth -c /srv/haraka domain add example.com      # once per domain
while read -r login; do
  sudo -u haraka haraka-suite auth -c /srv/haraka user add "$login"
done < logins.txt
```

A domain added here comes with `postmaster@` and `abuse@`, aliases of the first operator; `sudo -u haraka haraka-suite
roles ensure -c /srv/haraka` adds them to domains that have none.

`user add … --password-stdin` sets a password from standard input; `user passwd <login> --password-stdin` sets one
later. The admin API takes the same: `POST /api/v1/directory/principals` with `{"name": "...", "emails": [...],
"password": "..."}`.

## Enable impersonation

In `config/auth.ini`, then restart Haraka:

```ini
[main]
impersonation = true
```

An operator can then log in as any user over IMAP, POP3 and ManageSieve; a tenant admin as the users of its own
tenant. SMTP and the web never allow it. Each such login logs one line (`auth ok … user="admin@example.com"
impersonating="alice@example.com" protocol=imap ip=…`) and counts in `haraka_auth_impersonations_total`.

## Copy one mailbox

Dry run first; it lists the folders and what it would copy:

```sh
imapsync \
  --host1 old.example.com --ssl1 --user1 alice@example.com --password1 'old-password' \
  --host2 mail.example.com --ssl2 --user2 alice@example.com \
  --authuser2 admin@example.com --passfile2 admin.pass --authmech2 PLAIN \
  --automap --syncinternaldates --dry
```

- `--ssl1`/`--ssl2`: IMAPS on port 993 (add `--port1`/`--port2` for other ports).
- `--user2` is the mailbox; `--authuser2` and `--passfile2` (or `--password2`) are the operator's login.
  `--authmech2 PLAIN` is required: only PLAIN carries the authzid.
- `--automap` maps the special-use folders (`Sent Items`, `Deleted Items`, `[Gmail]/Sent Mail` …) onto Haraka's
  `Sent`, `Trash`, `Junk`, `Drafts`, `Archive`. Map any other folder by hand: `--f1f2 'Sent Messages=Sent'`. Skip
  folders with `--exclude '^Calendar$'`. From Gmail add `--gmail1`.
- `--syncinternaldates` keeps the received dates; flags (`\Seen`, `\Flagged`, keywords) are copied by default.

Run it again without `--dry`. The summary ends with `Detected 0 errors`, and `Final difference host2 - host1` shows
0 messages.

## Copy all mailboxes

`users.csv` holds `old login;old password;new login` per line:

```sh
while IFS=';' read -r user1 pass1 user2; do
  imapsync \
    --host1 old.example.com --ssl1 --user1 "$user1" --password1 "$pass1" \
    --host2 mail.example.com --ssl2 --user2 "$user2" \
    --authuser2 admin@example.com --passfile2 admin.pass --authmech2 PLAIN \
    --automap --syncinternaldates \
    < /dev/null > "sync-$user2.log" 2>&1 || echo "$user1" >> failed.txt
done < users.csv
```

`< /dev/null` keeps imapsync from reading the rest of the CSV. Rerun the loop for the users in `failed.txt`. Each run
copies only what is missing, so the loop can run every day until cutover. A wrong operator password fails every
login, and after a few the ban service blocks the imapsync host (Admin → Bans lifts it).

## Cutover

1. A day ahead, lower the TTL of the MX records (and of the client host names) to 300 seconds.
2. Point MX (and `autoconfig`, SRV records, the client host names) at Haraka. Publish the DNS records Haraka shows for
   each domain ([Setting up DNS](README.md#setting-up-dns)).
3. When the old server stops receiving mail, run the loop once more: the final delta.
4. Set `impersonation = false` (or remove it) in `auth.ini` and restart. imapsync logins as the operator now fail.
5. Give users their new passwords; their clients need the new server and password.

## Contacts and calendars

With an app password (`http` scope) for the user on each side. An operator can create one for the user:
`sudo -u haraka haraka-suite auth -c /srv/haraka app-password alice@example.com --label migration --scope http`; delete
it afterwards.

- **Files**: export `.vcf` and `.ics` from the old server or client, and import them in a client connected to the new
  account (Apple Contacts and Calendar, Thunderbird). CardDAV and CalDAV take one entry per upload:

  ```sh
  curl -u alice@example.com:<app password> -T card.vcf -H 'Content-Type: text/vcard' \
    https://mail.example.com/dav/addressbooks/<account>/default/<uid>.vcf
  ```

  `<account>` is in the `current-user-principal` of `PROPFIND https://mail.example.com/dav/`
  (`/dav/principals/<account>/`); calendars are at `/dav/calendars/<account>/default/<uid>.ics`.
- **[vdirsyncer](https://vdirsyncer.pimutils.org/)** copies collections server to server. Make the old side read-only so
  nothing goes back:

  ```ini
  [general]
  status_path = "~/.vdirsyncer/status/"

  [pair contacts]
  a = "old_contacts"
  b = "new_contacts"
  collections = [["contacts", "<old address book>", "default"]]
  conflict_resolution = "a wins"
  partial_sync = "ignore"

  [storage old_contacts]
  type = "carddav"
  read_only = true
  url = "https://old.example.com/dav/"
  username = "alice@example.com"
  password = "<old app password>"

  [storage new_contacts]
  type = "carddav"
  url = "https://mail.example.com/dav/"
  username = "alice@example.com"
  password = "<new app password>"
  ```

  Calendars: the same with `caldav` and Haraka's `default` calendar. Run `vdirsyncer discover`, then
  `vdirsyncer sync`.

## Sieve filters

[sieve-connect](https://github.com/philpennock/sieve-connect) over ManageSieve, as the user on the old server and as
the operator on Haraka:

```sh
sieve-connect --server old.example.com --user alice@example.com --list
sieve-connect --server old.example.com --user alice@example.com \
  --download --remotesieve filters --localsieve alice.sieve
sieve-connect --server mail.example.com --user admin@example.com --authzid alice@example.com --authmech PLAIN \
  --upload --localsieve alice.sieve --remotesieve filters
sieve-connect --server mail.example.com --user admin@example.com --authzid alice@example.com --authmech PLAIN \
  --activate --remotesieve filters
```

`--passwordfd 0 < admin.pass` reads the password from a file. Scripts that use extensions Haraka lacks fail on upload
with the reason; fix them and upload again.

## What does not transfer

- Passwords, app passwords, TOTP and passkeys: every user signs in with a new password and sets these up again.
- Server-side settings outside Sieve: vacation replies kept in the old server's own settings, forwarding rules, spam
  training and allow/block lists.
- Shared folders and their access rights (ACLs): copy shared mailboxes as their own accounts and share them again.
- Message UIDs: clients download the mail again after the switch.
- Delegations, distribution lists and aliases: recreate them (`haraka-suite auth … alias add`, admin UI groups).
