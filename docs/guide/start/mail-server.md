# A mail server in 15 minutes

Install Haraka v4 on a Linux server and end with working mail for your domain: DNS, a Let's Encrypt certificate,
webmail, and phones and desktops set up from an email address.

## What you need

- A Linux server with Node 24.22 or later and a public address. Inbound ports 25, 80, 443, 465, 587 and 993 open;
  143, 110/995 and 4190 for older clients and Sieve. Outbound port 25 must be open too: many clouds block it for new
  accounts ([Reverse DNS and port 25](../README.md#reverse-dns-and-port-25)).
- A domain whose DNS you can edit. The examples use `example.com`, the host `mail.example.com` and the address
  `203.0.113.10`.

Distribution packages of Node are too old (12 to 18). On RHEL, AlmaLinux or Rocky Linux 9, install the module:

```sh
sudo dnf module install nodejs:24
```

Elsewhere, install the newest Node 24 from nodejs.org into `/usr/local` and check its SHA-256 sum (on arm64, write
`linux-arm64` for `linux-x64`). Over an older Node there, `sudo rm -rf /usr/local/lib/node_modules/npm` first, else
npm breaks (`Class extends value undefined`):

```sh
cd /tmp
V=$(curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | awk '/linux-x64.tar.xz/{print $2}')
curl -fsSLO https://nodejs.org/dist/latest-v24.x/$V
curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | grep " $V\$" | sha256sum -c -
sudo tar -xJf $V -C /usr/local --strip-components=1 --no-same-owner --exclude='*.md' --exclude=LICENSE
node -v
```

## Install

```sh
sudo npm i -g haraka-suite
sudo useradd --system --create-home --home-dir /srv/haraka haraka
sudo -u haraka haraka-suite quickstart example.com --dir /srv/haraka --ip 203.0.113.10
```

Where the `haraka` user exists already (a v3 install), `useradd` fails: create the directory with
`sudo install -d -o haraka -g haraka /srv/haraka` instead. Every command that reads `/srv/haraka` runs as the `haraka`
user. On RHEL-family systems, sudo's `secure_path` leaves
out `/usr/local/bin`, where npm installs `haraka-suite` whichever way Node came: write every
`sudo -u haraka haraka-suite …` on this page as `sudo -u haraka env "PATH=$PATH" haraka-suite …`, and, with Node from
nodejs.org, `sudo npm …` as `sudo env "PATH=$PATH" npm …`. The systemd unit below needs no change.

Quickstart writes the install into `/srv/haraka` and prints:

- the first operator, `admin@example.com`, and its password, shown once (`--password-file <path>` writes it to a
  file instead);
- the URLs of the admin UI, the webmail, CalDAV/CardDAV and the Apple profile;
- the DNS records to publish, and a check of each one on the zone's own name servers: `missing` until you publish
  it, `wrong` where the domain already has a different record. Asking the name servers directly leaves no
  "no record" answer in the server's DNS cache.

Pass `--ip` once per public address, IPv6 included: they go into the A/AAAA and SPF records. With an IPv6 address
every listener binds `::`, which on Linux takes IPv4 too; without one, `0.0.0.0`. `--listen <address>` sets another.
`--host` changes the host name (default `mail.<domain>`). `haraka-suite quickstart --help` lists the rest.

## Run it as a service

`/etc/systemd/system/haraka.service`:

```ini
[Unit]
Description=Haraka mail server
After=network-online.target
Wants=network-online.target

[Service]
User=haraka
ExecStart=/usr/bin/env haraka-suite -c /srv/haraka
SyslogIdentifier=haraka
AmbientCapabilities=CAP_NET_BIND_SERVICE
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now haraka
journalctl -u haraka -f
```

`CAP_NET_BIND_SERVICE` lets the `haraka` user bind ports below 1024. The log ends with a `listening:` line naming every
port. `sudo -u haraka haraka-suite config check -c /srv/haraka` validates the config files without starting the
server; a value or key the schema does not allow is an error with its file and line.

## DNS

Publish the records quickstart printed: MX, A/AAAA for the mail host, SPF, DKIM, DMARC, MTA-STS, TLS-RPT and the
client discovery records (SRV, `autoconfig`, `autodiscover`). The admin UI does it for you on Route 53 and Cloudflare,
and gives a zone file for any other DNS host: sign in to `https://mail.example.com/admin/` as `admin@example.com`, open
**Domains** → `example.com`. The certificate is still self-signed, so accept the browser warning this once.

Then ask your hosting provider to set the PTR of `203.0.113.10` to `mail.example.com`. Receivers junk or refuse mail
from an address without one.

The **DNS** tab of the domain page checks every record live and says what to change; a record published but still hidden by a DNS
cache is green, with a neutral "propagating" note, for up to the zone's negative TTL. The server checks again every hour and shows a
banner while something is wrong. Details: [Setting up DNS](../README.md#setting-up-dns).

## TLS with Let's Encrypt

Once the A record and the `mta-sts`, `autoconfig` and `autodiscover` names resolve to the server, turn on ACME in
`/srv/haraka/config/onboard.ini`:

```ini
[acme]
enabled=true
```

```sh
sudo systemctl restart haraka
```

Quickstart already wrote `email=postmaster@example.com` and `listen` on port 80, where the HTTP-01 challenge is
answered. At start the server
orders one certificate for the mail host and the client names of every domain it hosts, serves it on every TLS port
and renews it 30 days before it expires. **Certificates** in the admin UI shows it. For your own
certificate instead, leave ACME off and replace `config/tls_key.pem` and `config/tls_cert.pem`.

A name is ordered only once it resolves through the zone's own name servers and, if `[dns] check_resolvers` lists
independent resolvers, through one of them. Until then the publish dialog shows **Waiting for DNS**, and the DNS check
orders the certificate by itself when the name appears. Let's Encrypt allows five failed validations per name and hour,
so a failed order is retried after 15 minutes, then 30, 60 and so on up to 6 hours, never more than
`max_failures_per_hour` (3) times an hour. The dialog says in plain words why an order failed and when the next try is;
the CA's own text is under **Details**. The schedule is kept in `acme/failures.json` and survives restarts.

## First sign-in

1. Open `https://mail.example.com/admin/`, sign in as `admin@example.com`, and change the password under **My
   account**.
2. Add the people: **Accounts** → add, with a password and a quota. From the shell:
   `echo 'their-password' | sudo -u haraka haraka-suite auth -c /srv/haraka user add alice@example.com --password-stdin`.
3. Open `https://mail.example.com/webmail/` and sign in as one of them. Send a message to an address at a large mail
   provider and look at its headers there: `dkim=pass`, `spf=pass` and `dmarc=pass` mean the DNS is right.

## Phones and desktops

Clients set themselves up from the email address and the password:

- **iPhone, iPad, Mac**: open `https://mail.example.com/mobileconfig?email=alice@example.com` in Safari and install the
  profile. It adds mail, calendars and contacts.
- **Thunderbird, Outlook**: add the account with the address; they find the settings through `autoconfig` and
  `autodiscover`.

Each user should use an app password per device (admin UI → **My account** → app passwords). Manual settings, calendars,
contacts and Android: [Mail clients](../README.md#mail-clients) and
[Calendars and contacts](../README.md#calendars-and-contacts).

## Next

- [Backups](../README.md#backups): `haraka backup` and `haraka restore`.
- [Moving from Dovecot and Postfix](../migrating.md): mailboxes, contacts, calendars and filters.
- [Guides](../guides.md): Sieve filters, vacation replies and every other topic.
