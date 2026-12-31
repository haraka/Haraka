v3 plugins from the corpus the v3-to-v4 result-key tests run unchanged:

- `haraka-plugin-rspamd` 1.6.2 (MIT): the v3 producer of the `rspamd` entry, installed beside the native check.
- `haraka-plugin-resque` 1.1.7 (MIT): reads `connection.results.get('auth')?.user`. It needs `axios`; the test installs a
  stand-in at that HTTP-client seam.
- `wildduck-reads.js`: not a copy. `haraka-plugin-wildduck` (EUPL-1.1+) cannot load here, so this plugin makes the reads
  it makes of `rspamd` and `tls` (`txn.results.get('rspamd')` score, action and symbols; `connection.results.get('tls')`
  enabled and cipher) and records what it saw.

`haraka-plugin-karma` and `haraka-plugin-redis` come from this repository's own dependencies.
