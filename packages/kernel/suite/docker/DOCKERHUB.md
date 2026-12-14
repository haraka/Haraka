# Haraka v4

[Haraka](https://harakamail.com) is a mail server written in TypeScript for Node.js. This image is Haraka v4's
`haraka-suite`: SMTP in and out with a queue, SPF, DKIM, ARC and DMARC, the mailbox store, IMAP, POP3, JMAP,
CalDAV/CardDAV, ManageSieve, webmail, an admin UI, onboarding (DNS records, Let's Encrypt, DKIM keys) and an MCP
endpoint, from one container. Haraka v3 plugins and config work unchanged. v4 is a prerelease.

The same image is published as [`ghcr.io/haraka/haraka`](https://github.com/haraka/Haraka/pkgs/container/haraka).

## Tags

- `next`: the newest prerelease (`4.0.0-alpha.<n>`). Until 4.0.0 it is the only moving tag.
- `<version>`: one release, such as `4.0.0-alpha.5`.
- `4` and `latest`: the newest release, from 4.0.0 on.

Architectures: `linux/amd64` and `linux/arm64`. Each image has provenance and an SBOM.

## Quick start

```sh
docker run -d --name haraka --restart unless-stopped --read-only --tmpfs /tmp \
  -e HARAKA_DOMAIN=example.com -e HARAKA_PUBLIC_IPS=203.0.113.10 -v haraka-data:/data \
  -p 25:25 -p 587:587 -p 465:465 -p 143:143 -p 993:993 -p 80:80 -p 443:443 \
  harakamail/haraka:next
docker logs haraka                          # the DNS records to publish
docker exec haraka cat /data/admin.password
```

The first start on an empty `/data` writes an install for `HARAKA_DOMAIN` (`haraka quickstart`): the config, the
first operator `admin@<domain>` with a generated password in `/data/admin.password` (mode 0600, never in the log),
a `postmaster` alias, a DKIM key and a self-signed certificate. The log prints the DNS records to publish. Later starts
run the install in `/data`.

Then open `https://mail.<domain>/admin/` (admin UI) and `https://mail.<domain>/webmail/`, sign in as
`admin@<domain>` and change the password.

Add a mailbox from the admin UI, or on the command line:

```sh
echo 'a-long-password' | docker exec -i haraka haraka-suite auth -c /data user add alice@example.com --password-stdin
```

## Environment

Read on the first start only, when `/data` holds no install:

| Variable            | Use                                                                    |
| ------------------- | ---------------------------------------------------------------------- |
| `HARAKA_DOMAIN`     | the mail domain (required on the first start)                          |
| `HARAKA_HOST`       | the server's host name (default `mail.<domain>`)                       |
| `HARAKA_ADMIN`      | the first operator (default `admin@<domain>`)                          |
| `HARAKA_PUBLIC_IPS` | the server's public IPv4/IPv6 addresses, space-separated (SPF, A/AAAA) |

## Ports

| Port      | Use                                                                         |
| --------- | --------------------------------------------------------------------------- |
| 25        | inbound MX (STARTTLS)                                                       |
| 587 / 465 | submission (STARTTLS / implicit TLS, AUTH required)                         |
| 143 / 993 | IMAP (STARTTLS) / IMAPS                                                     |
| 110 / 995 | POP3 / POP3S                                                                |
| 4190      | ManageSieve                                                                 |
| 80        | Let's Encrypt HTTP-01 challenges; other requests redirect to 443            |
| 443       | HTTPS: webmail, admin UI, JMAP, CalDAV/CardDAV, autoconfig, MTA-STS, MCP    |

Publish only the ports you use.

## Volume

Everything the server writes is under `/data`; the root file system can be read-only.

- `/data/config/`: the config files (`smtp.ini`, `onboard.ini`, `plugins`, ...), the DKIM keys and the certificate.
- `/data/data/`: accounts, mail, calendars and contacts (SQLite and blob files).
- `/data/queue/`: the outbound queue.
- `/data/admin.password`: the first operator's generated password.

The server runs as the image's non-root `node` user (uid 1000). A named volume gets the right owner by itself; a bind
mount (`-v /srv/haraka:/data`) must be a directory uid 1000 can write.

To change a config file, copy it out, edit it, write it back and restart:

```sh
docker cp haraka:/data/config/onboard.ini .
docker exec -i haraka sh -c 'cat > /data/config/onboard.ini' < onboard.ini
docker restart haraka
```

## TLS

The certificate is self-signed until you set `enabled = true` under `[acme]` in `/data/config/onboard.ini` (Let's
Encrypt, HTTP-01: port 80 must reach the container), or put your own certificate in `/data/config/tls_key.pem` and
`/data/config/tls_cert.pem`.

## Compose

```yaml
services:
  haraka:
    image: harakamail/haraka:next
    restart: unless-stopped
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    # lets the non-root user bind ports below 1024 (Docker's default since 20.10)
    sysctls:
      net.ipv4.ip_unprivileged_port_start: 0
    environment:
      HARAKA_DOMAIN: example.com
    volumes:
      - haraka-data:/data
    ports:
      - "25:25"
      - "587:587"
      - "465:465"
      - "143:143"
      - "993:993"
      - "80:80"
      - "443:443"

volumes:
  haraka-data:
```

```sh
docker compose up -d
docker compose exec haraka cat /data/admin.password
```

The repository's [compose.yaml](https://github.com/haraka/Haraka/blob/v4/packages/kernel/suite/docker/compose.yaml)
adds an optional `filter` profile with Rspamd and Valkey for spam scoring.

## Health check

The image's `HEALTHCHECK` requests `https://127.0.0.1/api/v1/livez` every 30 seconds; `docker ps` shows `healthy`
once the server answers.

## Logs

The server logs to stdout: `docker logs haraka`. `/data/config/log.ini` sets `level` (`info`) and `format` (`text`,
`json` or `logfmt`).

## Upgrading

1. Back up the volume ([Backups](https://harakamail.com/guides/backups)): schema changes apply themselves at start,
   and only the backup takes you back.
2. Check the config with the new release:
   `docker run --rm -v haraka-data:/data --entrypoint /app/node_modules/.bin/haraka-suite harakamail/haraka:<version> config check -c /data`
3. Pull the new image and recreate the container with the same volume (`docker compose pull && docker compose up -d`).

Read the release's [changelog](https://github.com/haraka/Haraka/blob/v4/packages/kernel/suite/CHANGELOG.md) first.

## Documentation

- [Install guide, Docker section](https://harakamail.com/guides/install#docker)
- [Setting up a mail server](https://harakamail.com/start/mail-server), [DNS](https://harakamail.com/guides/dns),
  [TLS](https://harakamail.com/guides/tls), [Upgrades](https://harakamail.com/guides/upgrades)
- [Config reference](https://harakamail.com/reference/config) and [CLI reference](https://harakamail.com/reference/cli)
- Coming from Haraka v3: [upgrading](https://harakamail.com/start/from-v3)

## Project

- Source: [github.com/haraka/Haraka](https://github.com/haraka/Haraka/tree/v4) (branch `v4`)
- Issues: [github.com/haraka/Haraka/issues](https://github.com/haraka/Haraka/issues)
- Questions and announcements: the [Haraka mailing list](https://harakamail.com/lists/haraka@harakamail.com/)
- Licence: [MIT](https://opensource.org/license/mit)
