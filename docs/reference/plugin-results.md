# Plugin results

Plugins hand findings to each other through the results store: `results.add` in one plugin, `results.get('spf')` in
another, and score rules in `karma.ini`. These keys are a contract, so the built-in replacements of v3 plugins write
what the v3 plugin wrote.

## Mail authentication

The checks `spf`, `dkim`, `arc` and `dmarc` store their findings under their own name in the transaction results: `ctx.results.of('spf')`, or `connection.transaction.results.get('spf')` in a v3 plugin.

### SPF

The first two keys are native. The others are the keys of haraka-plugin-spf, written for v3 plugins: deprecated, kept for compatibility, not frozen.

| Key      | Value                                                                                                               | Since     | Status                                       | Read by                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------- | --------- | -------------------------------------------- | ------------------------------------------------------------------------------------ |
| `mfrom`  | `pass`, `fail`, `softfail`, `neutral`, `none`, `temperror` or `permerror`                                           | native    | current                                      | `[policy]` rules such as `mfrom=fail` in `spf.ini`                                   |
| `domain` | the domain checked: the MAIL FROM domain, or the HELO name for the null sender                                      | native    | current                                      | known-senders                                                                        |
| `scope`  | `mfrom`, or `helo` for the null sender                                                                              | v3 compat | deprecated: kept for v3 plugins, not frozen | haraka-plugin-watch                                                                  |
| `result` | `Pass`, `Fail`, `SoftFail`, `Neutral`, `None`, `TempError` or `PermError`; any other native result is `Unknown (<result>)` | v3 compat | deprecated: kept for v3 plugins, not frozen | karma (`result_awards` 150 to 154), known-senders, haraka-plugin-rspamd, zone-eu-rspamd, haraka-plugin-watch |
| `pass`   | `[domain]` when the result is `Pass`, else `[]`                                                                     | v3 compat | deprecated: kept for v3 plugins, not frozen | haraka-plugin-headers (`from_phish`)                                                 |

All keys sit in the transaction results, where haraka-plugin-spf 2.x wrote `mfrom` results and `pass`. Version 1.x wrote `pass` to the connection results, where headers never read it.

For the null sender the check runs on the HELO name and the entry has `scope: 'helo'`. haraka-plugin-spf kept that entry in the connection results; v4 keeps it in the transaction results, which known-senders, rspamd and zone-eu-rspamd read first. v4 has no SPF check of HELO for other senders.

Karma subscribes to results as they are written. The values of one `results.add` reach it as a single message, so a native entry reaches karma as `{ plugin: 'spf', result: { mfrom, domain, scope, result, pass } }`.

### DKIM, DMARC and ARC

`dkim`, `dmarc` and `arc` write only their native keys. v3 plugins read the DKIM keys `pass` and `fail`, the signing domains that passed and failed.

## Content filters, authentication and TLS

## Queue, status and other built-ins
