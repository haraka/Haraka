v3 plugins from the corpus the v3-to-v4 result-key tests run unchanged:

- `haraka-plugin-rspamd` 1.6.2 (MIT): the v3 producer of the `rspamd` entry, installed beside the native check.
- `haraka-plugin-resque` 1.1.7 (MIT): reads `connection.results.get('auth')?.user`. It needs `axios`; the test installs a
  stand-in at that HTTP-client seam.
- `haraka-plugin-dmarc-perl` 1.0.3 (MIT): reads `txn.results.get('rspamd').symbols.R_DKIM_ALLOW` and the other `R_DKIM_*` and
  `R_SPF_*` names, and posts what it found to a DMARC service. Its `address-rfc2822` is `@haraka/email-address` through a
  small adapter written by the test.
- `zilter-reads.js`: not a copy. `haraka-plugin-zilter` is EUPL-1.1+; this plugin makes its read of `rspamd` (`action`,
  `score` and `Object.values(symbols).map(({ name, score, metric_score }) => ...)`) and records it.
- `wildduck-reads.js`: not a copy. `haraka-plugin-wildduck` (EUPL-1.1+) cannot load here, so this plugin makes the reads
  it makes of `rspamd` and `tls` (`txn.results.get('rspamd')` score, action and symbols; `connection.results.get('tls')`
  enabled and cipher) and records what it saw.

`haraka-plugin-karma` and `haraka-plugin-redis` come from this repository's own dependencies.
