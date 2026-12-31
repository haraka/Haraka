# Haraka v4 guides

Task-oriented guides for running Haraka v4 and writing plugins for it.

## Start

- [A mail server in 15 minutes](start/mail-server.md): install, DNS, Let's Encrypt, webmail and clients.
- [Relay mail from your app](start/relay.md): submission with AUTH, DKIM signing, delivery and bounces.
- [Bulk sending](start/bulk.md): the inject API, IP pools and warm-up, shaping, suppression and events.
- [Coming from Haraka v3](start/from-v3.md): what changes, and running v3 plugins unchanged.
- [Migrating mailboxes](migrating.md): from Dovecot, Postfix setups or any IMAP server.

## Running a server

The [guides](guides.md) cover each topic:

- [DNS](README.md#setting-up-dns), [reverse DNS and port 25](README.md#reverse-dns-and-port-25)
- [Mail clients](README.md#mail-clients), [calendars and contacts](README.md#calendars-and-contacts),
  [files](files.md), [AI assistants](ai-assistants.md), [testing with real clients](real-clients.md)
- [Admin UI and API](README.md#admin), [metrics](../METRICS.md)
- [Languages](languages.md): English and Canadian French, defaults for a server, domain, list and booking page
- [Backups](README.md#backups), [durability](README.md#durability-fsync), [cluster](README.md#cluster)
- [Upgrading v4](upgrading.md), [upgrading from v3](../../packages/kernel/haraka/v3-to-v4.md)

## Plugins

- [Writing a plugin](plugins/writing.md): native and v3-style, with tests.
- [Porting a v3 plugin](plugins/porting-from-v3.md): moving a v3 plugin to the native API, and the traps on the way.
- [Extending the API](plugins/extending-the-api.md): HTTP routes from a plugin or a service, with tests.
- [Localizing a plugin](plugins/localizing.md): a catalog in English and Canadian French for the text a plugin writes.
- [The test kit](../../packages/kernel/testing/README.md)
- [v3 plugin parity](../reference/v3-plugin-parity.md)
