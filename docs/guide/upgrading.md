# Upgrading Haraka v4

Move an install to a newer v4 release: back up, check the config with the new release, install, restart. Schema
changes apply themselves at start; going back needs the backup.

## One server

```sh
haraka-suite --version
sudo -u haraka npx --yes haraka-suite@<version> config check -c /srv/haraka
sudo npm i -g haraka-suite@<version>
sudo systemctl restart haraka
```

1. Read the release's [CHANGELOG](../../CHANGELOG.md) for changed settings and behaviour.
2. Back up first: [Backups](README.md#backups). It is the only way back after a schema change (below).
3. Run the new release's `config check` before you install it. It validates every file the services in
   `config/services` and the plugins in `config/plugins` read, against the new release's schemas. An invalid value
   or a key the release does not define is an error naming the file, line, section and key
   (`error: outbound.ini line 4: [retry] max_agee: unknown key; did you mean max_age?`); fix each one, then run it
   again. At start the same unknown key is only a warning in the log, and an invalid value stops the service that
   reads it. Files without a schema (a v3 plugin's own ini) are `note:` lines, listed as not checked. It also opens the
   TLS and DKIM key files and checks the install and queue directories are writable, as the user that runs it.
4. Install the new version, then restart soon: the running server still has the old code loaded.
5. A restart drains first: open sessions finish or get `421`, for up to `smtp.ini [main] drain_timeout` (quickstart
   sets 10 s). Senders retry; the queue stays on disk.

`haraka` alone (the MTA) upgrades the same way with `npm i -g haraka@<version>`.

## Schemas

The mail store, the queue (`sqlite`, `postgres`), the directory, mailing lists and the Postgres search index each
record their schema version. At start the server brings each one to the version it was built for; nothing needs to be
run by hand. The mail store's upgrade from every released schema is tested.

The reverse does not hold. An older release refuses a schema a newer one wrote, and does not start:

```
[boot] DirectoryError: directory schema v3 is newer than this build (v2)
```

To roll back after such an upgrade, stop the server, restore the backup taken before it, and install the old version.

## A cluster

Nodes that share Postgres and S3 ([Cluster](README.md#cluster)) take turns: upgrade and restart one node at a time,
behind the load balancer or MX list. The first upgraded node migrates the shared schemas, under a database lock, so
nodes that start together wait for each other. From then on an older node refuses to restart: finish the rollout, and
roll back the whole cluster from the database and bucket backups.

## Releases before 4.0.0

An alpha (`4.0.0-alpha.N`) may change settings, the plugin API and stored data; its changelog says what to do.

From `4.0.0-beta.1` to `4.0.0`:

- **Fixes only.** No new features until 4.0.0.
- **Configuration.** A key a beta reads keeps its name, meaning and default. A new key is added only to fix a bug,
  with a default that keeps the old behaviour where that is safe.
- **Plugins.** The v4 plugin API and the v3 plugin layer do not change, except to fix a bug.
- **Stored data.** Every beta upgrades in place, at start, from the last alpha and from every earlier beta (see
  [Schemas](#schemas)); each of those upgrades is tested.

A fix that cannot keep one of these is listed first in the release's changelog, with the steps to take.
