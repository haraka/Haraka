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
| `result` | `Pass`, `Fail`, `SoftFail`, `Neutral`, `None`, `TempError` or `PermError` | v3 compat | deprecated: kept for v3 plugins, not frozen | karma (`result_awards` 150 to 154), known-senders, haraka-plugin-rspamd, zone-eu-rspamd, haraka-plugin-watch |
| `pass`   | `[domain]` when the result is `Pass`, else `[]`                                                                     | v3 compat | deprecated: kept for v3 plugins, not frozen | haraka-plugin-headers (`from_phish`)                                                 |

All keys sit in the transaction results, where haraka-plugin-spf 2.x wrote `mfrom` results and `pass`. Version 1.x wrote `pass` to the connection results, where headers never read it.

For the null sender the check runs on the HELO name and the entry has `scope: 'helo'`. haraka-plugin-spf kept that entry in the connection results; v4 keeps it in the transaction results, which known-senders, rspamd and zone-eu-rspamd read first. v4 has no SPF check of HELO for other senders.

Karma subscribes to results as they are written. The values of one `results.add` reach it as a single message, so a native entry reaches karma as `{ plugin: 'spf', result: { mfrom, domain, scope, result, pass } }`.

### DKIM, DMARC and ARC

`dkim`, `dmarc` and `arc` write only their native keys. v3 plugins read the DKIM keys `pass` and `fail`, the signing domains that passed and failed.

## Content filters, authentication and TLS

Each table lists the keys one producer writes into its results entry. Keys marked "v3 compat" are present for v3
plugins: deprecated, kept for compatibility, not frozen. Native keys do not change.

### rspamd

Entry `rspamd`, transaction scope, written once the scan answers. An unreachable Rspamd gives `action=error` and none of
the compat keys.

| Key | Value | Since | Status | Read by |
| --- | --- | --- | --- | --- |
| `action` | Rspamd's action, spaces as underscores (`no_action`, `add_header`, `reject`, `skipped`, `error`) | native | current | karma (`action`), wildduck family and zilter (`action`) |
| `score` | the message's score | native | current | karma (232 to 236), wildduck family, zilter |
| `required` | the score Rspamd rejects at | native | current | |
| `symbols` | list of symbol names, highest score first | native | current | karma (`symbols`, matched against the names) |
| `is_spam` | `true` for every action but `no_action` and `greylist`; Rspamd's own answer when it gives one | v3 compat | deprecated: kept for v3 plugins, not frozen | karma (`is_spam`) |
| `required_score` | the same number as `required` | v3 compat | deprecated: kept for v3 plugins, not frozen | |

`is_spam` and `required_score` are not findings: rules and policies match on the native keys only.

Two v3 shapes are not reproduced. v3 wrote `action` with spaces (`add header`) and `symbols` as a map of name to
score. The wildduck family, `haraka-plugin-dmarc-perl` and zilter read `symbols` as that map, so they see no symbols
from the native check. Karma's `symbols` awards match names, which v3's map never gave it.

### auth and relay

Entries `auth` and `relay`, connection scope, written when AUTH succeeds (the login also grants relaying) and, for
`auth`, when it fails. This holds for the built-in auth plugins and for v3 auth plugins that inherit `auth/auth_base`.

| Entry | Key | Value | Since | Status | Read by |
| --- | --- | --- | --- | --- | --- |
| `auth` | `pass` | the auth plugin's name: the v3 plugin's `name`, else `auth/sasl` | v3 compat | deprecated: kept for v3 plugins, not frozen | karma (160, 162) |
| `auth` | `fail` | `<plugin name>/<method>` for a wrong password, an unknown user or a disabled account | v3 compat | deprecated: kept for v3 plugins, not frozen | karma (160, 161) |
| `auth` | `method` | the mechanism, upper case (`PLAIN`, `LOGIN`, `CRAM-MD5`) | v3 compat | deprecated: kept for v3 plugins, not frozen | |
| `auth` | `user` | the login name | v3 compat | deprecated: kept for v3 plugins, not frozen | `auth/auth_base` `constrain_sender`, `haraka-plugin-resque` |
| `relay` | `pass` | the auth plugin's name | v3 compat | deprecated: kept for v3 plugins, not frozen | `haraka-plugin-relay` tests |

Cancelled exchanges, malformed credentials and a backend that cannot answer (454) write nothing, as in v3.

### tls

Entry `tls`, connection scope, written when the connection becomes encrypted: after STARTTLS, or at connect on an
implicit TLS listener. v3 wrote it for STARTTLS only. All keys are v3 compat (the copy of `connection.tls`).

| Key | Value | Since | Status | Read by |
| --- | --- | --- | --- | --- |
| `enabled` | `true` | v3 compat | deprecated: kept for v3 plugins, not frozen | wildduck family |
| `advertised` | `true` after STARTTLS, `false` on an implicit TLS listener | v3 compat | deprecated: kept for v3 plugins, not frozen | |
| `verified` | the client certificate verified against the configured CAs | v3 compat | deprecated: kept for v3 plugins, not frozen | |
| `cipher` | `{ name, version, standardName }`; `name` holds the standard name | v3 compat | deprecated: kept for v3 plugins, not frozen | wildduck family |
| `verifyError` | why verification failed; absent when it did not | v3 compat | deprecated: kept for v3 plugins, not frozen | |

v3 also stored `peerCertificate`, the whole certificate object. It is not written.

## Queue, status and other built-ins
