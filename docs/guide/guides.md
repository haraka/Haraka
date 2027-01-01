# Guides

Running a Haraka v4 server, one topic per page.

- [Install](README.md#install): npm, quickstart and Docker installs.
- [DNS](README.md#setting-up-dns): publishing the records, reverse DNS and port 25.
- [Ports and TLS](README.md#ports): the listeners, their security and post-quantum TLS.
- [Mail clients](README.md#mail-clients): client settings, calendars and contacts, webmail.
- [Testing with real clients](real-clients.md): which clients are checked, and a checklist for the rest.
- [Label keywords](../reference/label-keywords.md): how a webmail label reads in IMAP, Sieve and JMAP; limits and deletion.
- [Files](files.md): per-account folders and files over WebDAV, JMAP and the webmail; mounting, sharing, Trash and quota.
- [AI assistants (MCP)](ai-assistants.md): connecting Claude and other assistants to mail and the server.
- [Languages](languages.md): English and Canadian French; the setting for a person, a server, a domain, a list and a booking page.
- [DMARC reports](dmarc-reports.md): reading the aggregate reports sent to a domain's `rua` addresses; the settings, what is kept, the CLI and API.
- [Domains, users and admin](README.md#domains-and-users): accounts, aliases, app passwords, the admin UI and API.
- [Filters and scanners](README.md#filters): Sieve filters, vacation replies, bounces, milters and scanners.
- [Video calls on booking pages and meetings](README.md#video-calls-in-bookings-and-meetings): Jitsi as a Service or a self-hosted Jitsi, through `haraka-plugin-jitsi`.
- [Clustering](README.md#cluster): several nodes on one PostgreSQL database and one S3 bucket.
- [Monitoring](../../packages/observability/otel/README.md): OpenTelemetry traces of sessions and deliveries.
- [Backups and durability](README.md#backups): `haraka backup`, `haraka restore` and the fsync settings.
- [Retention and legal hold](../../packages/kernel/suite/README.md#retention-holds-and-exports-srcretention): deleting
  old mail by policy, holds and exports.
- [Upgrades](upgrading.md): moving to a newer v4 release.
- [Serve a website](README.md#serve-a-website-from-haraka): a static site on the HTTPS listener.
- [Extending the API](plugins/extending-the-api.md): routes a plugin or a service adds to the HTTP listener.
- [Porting a v3 plugin](plugins/porting-from-v3.md): moving a v3 plugin to the native API, and the traps on the way.
