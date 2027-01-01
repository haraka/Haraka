# haraka

## 4.0.0-alpha.33

No changes in this release.

## 4.0.0-alpha.32

### Patch Changes

- 8945893: feat(plugin): config files and defaults
- 4818f8f: fix(v3): helo DISCONNECT sends the hello
- 9f64012: feat: write v3 result keys for rspamd, auth, tls
- 1a05ee1: fix(deps): @haraka/config 2.3.0
- 6d9d49c: fix: escape admin route paths; drop dead points
- 3d0db2f: feat(mailauth): v3 keys in the spf results
- 5c938e9: refactor: PackageExtension
- 7ba37a6: feat: redisServiceRef for plugins
- 5312040: feat: root exports for plugin authors
- 6d80a16: docs: JSDoc for the plugin objects reference
- 2296291: feat(notes): notes.x shares the v3 store
- 70cfb38: fix(v3): reply codes match v3 on the wire
- 8b61345: feat(rspamd): v3 symbols map
- Updated dependencies [6d80a16]
  - @haraka/smtp@4.0.0-alpha.8

## 4.0.0-alpha.31

### Patch Changes

- 819b0d6: fix(onboard): DNS check asks each source
- 87559f7: feat(sasl): DomainInfo dmarcReports
- affd577: fix(deps): @haraka/config 2.2.1
- ce48b38: docs: init_http is never run

## 4.0.0-alpha.30

### Patch Changes

- 3a69ae0: fix(smtp): accept U-label recipients
- 925aad8: refactor(outbound): share header text helpers
- 181bade: fix(queue): end a lease that expires mid-admin
- 925aad8: fix(idna): enforce IDNA2008 label rules
- 925aad8: fix(smtp): RFC 6531 trace, DSN and 8-bit relay
- 3854bb9: fix(smtp): keep the transaction in queue_ok
- 3a69ae0: fix(dns): query the A-label of an IDN name
- fd1f05b: feat(idna): shared domain and address canonicalisation
- 8b9008e: fix(smtp): run reset_transaction on disconnect
- 9ec6bec: fix(smtp_forward): no DATA after a refused rcpt
- 3a69ae0: fix(outbound): downgrade IDN mail for old peers
- 925aad8: fix(mailauth): A-labels in DKIM, SPF, A-R for IDN
- Updated dependencies [c2ea5fa]
- Updated dependencies [925aad8]
- Updated dependencies [b6bd68d]
  - @haraka/smtp@4.0.0-alpha.7

## 4.0.0-alpha.29

No changes in this release.

## 4.0.0-alpha.28

### Patch Changes

- 0008c41: feat(admin): release one quarantined queue item
- 1a0152d: fix(http): /readyz refuses a non-operator session

## 4.0.0-alpha.27

### Patch Changes

- b9666cd: fix(jmap): push masked address changes
- c77d5d6: fix(outbound): warm-up view, import line numbers

## 4.0.0-alpha.26

### Patch Changes

- 6cb70c3: feat(i18n): unsubscribe page in French
- 2b79774: feat: add the haraka/i18n catalog module
- dce5f70: fix(unsubscribe): tap-sized button
- ba4658e: feat(config): list i18n.ini
- a10c3ef: feat(sasl): DomainInfo language
- e4a16af: fix(outbound): keep DSN and TLS-RPT 7-bit

## 4.0.0-alpha.25

### Patch Changes

- 9dd303d: fix(backup): restore past a plugin that is not installed
- 2b64c39: feat(backup): S3 instance-role credentials
- 0286641: feat: built-in backup and restore

## 4.0.0-alpha.24

No changes in this release.

## 4.0.0-alpha.23

### Patch Changes

- 87c02b3: fix(wire): drop a socket with no peer address

## 4.0.0-alpha.22

### Patch Changes

- 4dee098: feat(rights): add the files share kind
- 4a0a7fd: fix(http): no request timeout; hold 100-continue
- 2cdfd1e: fix(http): deliver 413 for over-limit bodies
- 5551187: feat(auth): per-domain files switch

## 4.0.0-alpha.21

No changes in this release.

## 4.0.0-alpha.20

### Patch Changes

- 198d20a: feat: domain switch for video calls
- 6e0a13f: feat: booking page addresses per mail domain

## 4.0.0-alpha.19

No changes in this release.

## 4.0.0-alpha.18

### Patch Changes

- 4f3d8ec: feat(booking): video call provider seam

## 4.0.0-alpha.17

### Patch Changes

- 1557cba: fix: sign own DSNs once per DKIM domain
- 9363210: fix: turn a listener off with an empty value
- 6f60924: fix: quiet two boot messages
- e6046fd: fix: DKIM-sign JMAP submissions and MDNs
- 74b0604: fix(smtp): no AUTH on a listener with auth = none
- 9ca0eb9: fix: keep admin.token in data/

## 4.0.0-alpha.16

### Patch Changes

- eca0bab: fix(smtp): drop the never-run tls_cert hook
- b7d0d40: feat: export v3HeadersDecoded
- 803b053: feat: add a resolver seam to publicFetch
- 281c358: feat: deliver to masked addresses
- b7d0d40: feat: export parseAddress, buildAddress
- 95e166f: fix(v3): apply add_body_filter and set_banner
- 7fec83b: fix: own Authentication-Results on every message
- d1baa9a: fix(smtp): refuse STARTTLS inside TLS
- a0e136d: fix: keep forged own A-R as Original-A-R
- 9e5d1fc: fix(smtp): drop the never-run rcpt_rewrite hook
- 965e6a2: feat: add the built-in footer plugin
- ab4d9fa: feat(smtp): run the body_filter hook after DATA
- 7eec229: feat: domain switch for booking pages
- a43d7de: fix(smtp): name the txn id once in the DATA 250
- 4342d15: feat: add haraka masked and its admin API
- 9cb0682: feat(arc): seal relayed mail as haraka-plugin-arc
- afb5a3d: feat: run body filters on JMAP submissions
- 9cb0682: fix(dkim): honour notes.dkim_signed, sign DSNs
- 9cb0682: fix(dkim): pick the signing domain as dkim 1.x
- Updated dependencies [d1baa9a]
  - @haraka/smtp@4.0.0-alpha.6

## 4.0.0-alpha.15

### Patch Changes

- 40b1c0c: fix(lists): trust only an aligned From to post
- 4a8efbb: fix(auth): hide locks, cap sprayers per minute
- e3daa3e: perf(v3): build the compat Connection's state once
- e95d3e6: fix(cli): config check refuses unreached scopes
- 16337d0: fix(fbl): act only on proven complaint reports
- c445dc4: fix(dkim): sign with a v3 dkim.ini [sign]
- bfd8428: fix(ban): lock accounts per source, not globally
- 12f4429: feat(core): add an eviction hook to Lru
- 831c906: fix(kv): never evict bans, locks or revocations
- 7bb1f82: fix(cli): name the install's user in the hint
- d1bf8a2: perf(dkim): keep file keys in the shared Lru
- 66ffa3e: fix(ban): keep account locks past auto_ban_rate
- 8b5c214: perf(kv): evict the oldest key in O(1)
- a95b58e: feat(sasl): DirectoryBackend.endSearch
- 6f0dbc8: fix(v3): queue_ok params carry the txn id
- 38cc23f: perf(cli): load undici only for https admin
- 2a5e025: fix(queue): report each partition of a fan-out
- 6e487ec: fix(ban): slow sprayers, soft-lock unknown names
- 85dd4b2: fix(dkim): sign a domain once with dkim and dkim_sign
- e8d18fb: fix(queue): persist a deferred admin change
- 2cd49ce: fix(outbound): trust only provider MX for shaping
- d437c82: fix(core): refuse plugin scopes SMTP never runs
- 5e8c363: perf(smtp): remember is_local/is_private per address
- 94804c3: fix(cli): a boot HarakaError prints one line
- 2a46ce7: fix(queue): close waits for watch refreshes
- c445dc4: fix(v3): message_stream is an EventEmitter
- f8b44cc: refactor(core): drop unused Kernel.sameChains
- 1b3821f: fix(smtp): the 250 after DATA names the txn id
- 94804c3: fix(supervisor): exit 1 when a worker never starts
- 13f8de1: fix(admin): answer a partial fan-out with 207
- 4d4053a: feat(fbl): take a list VERP address as proof
- 38cc23f: perf(tls): hash a certificate once per object
- 2a5e025: fix(queue): defer admin changes of a live attempt
- 94804c3: fix(http): say a listener change needs a restart
- Updated dependencies [19e7220]
- Updated dependencies [d78f91b]
- Updated dependencies [3aa18aa]
  - @haraka/message-index@4.0.0-alpha.5

## 4.0.0-alpha.14

### Patch Changes

- 3181299: fix(queue): index only own FS queue partition
- 21ed79a: fix(queue): one directory per FS queue partition
- 9bfad19: fix(queue): partition admin changes by the owner

## 4.0.0-alpha.13

### Patch Changes

- eed39e3: feat(auth): per-domain subaddress separators
- 537ebde: fix(testing): real header and envelope editors
- bd2071d: perf(ban): index bans in a ring of slots
- c0af896: fix(legacy): split send_email lines linearly
- e763580: fix(core): setLevel stays within its subtree
- ce13dcd: fix(rspamd): send UTF-8 envelope header bytes
- c815b50: fix(kernel): cap timers at the longest Node arms
- 24a2354: fix: drop the double space in listening line
- d64d4e9: fix(mtahooks): bound header diff of big messages
- e61f9f6: fix(queue): store ENVID with xtext decoded
- 55ff916: fix(mtahooks): keep server env from scanners
- c2d5303: fix(haraka): set up modules before extendees
- 5624ba5: fix(shaping): poll the cluster store one at a time
- 97c4c82: fix(outbound): collect TLS-RPT only when enabled
- 3c673f9: perf(queue): look up each rcpt domain once
- 848eaee: fix(fbl): parse ARF headers in linear time
- a951f46: fix(suppression): answer a bad DELETE target 400
- 93024eb: perf(mtahooks): apply header edits in one pass
- 21e3b76: fix(metrics): cap series per metric family
- b1513fc: perf(dkim): keep one file key store per keys_dir
- 4d3f9bc: fix(queue): reclaim only leases of this host
- 24a2354: fix: restart the only worker after a crash
- fd727ea: fix(mailauth): parse authserv-id in linear time
- bd7243f: refactor(v3): declare AddressShape once
- c73f952: docs(smtp): fix the hasQueuePlugin doc comment
- 24a2354: feat: mark config check lines error or note
- c557990: fix(queue): lease by rename in a partitioned FS queue
- f8cbf84: fix(smtp_forward): default tls to opportunistic
- 0be8b4a: fix(wire): cancel write-streams on close
- 351361b: fix(tls): key contexts by certificate hash
- 0725275: feat(webmail): name the home-screen app by host
- 49904a8: fix(mtahooks): reject a cut-off scanner reply
- 24a2354: fix: write admin.token only with http.ini on
- 31790c2: fix(outbound): let a shared lookup outlive its caller
- 90a89ef: fix(smtp): do not queue after a client disconnect
- d5ea665: perf(outbound): trim per-message hot-path costs
- 21da2bf: fix(smtp): reset relaying and AUTH on XCLIENT
- 24a2354: fix: one-line error when the admin API is off
- 0ffb919: fix(smtp): drop a stale SASL success on new AUTH
- df2290e: perf(redis): join RESP chunks once a reply is in
- 3e7c268: fix(supervisor): reset backoff after a stable run
- 51fa82a: fix(outbound): read only headers for an HDRS DSN
- 2c2252c: fix(fbl): skip a complaint target the list refuses
- 45b15af: fix(mailauth): cancel ARC checks that time out
- 83c0afe: fix(queue): release leases of an aborted lease call
- e29d5ee: fix(cli): list only v3 plugins that can load
- 8cdbe88: fix(sasl): read EXTERNAL login from cert fields
- a8d93a8: fix(queue): reject a bad list cursor as RangeError
- 3461499: fix(legacy): stop body readers that cannot finish
- 25b8d64: fix(v3): compile a plugin once, on its own lines
- 8e7e068: fix(legacy): send_email takes rfc2821 addresses
- 458bce3: chore(deps): drop unused runtime dependencies
- a2da8c4: fix(haraka): reload native plugin config
- 37933c0: fix(wire): remove connect abort listeners
- a9b5d15: fix(outbound): check DNS reply source and question
- 4d115b9: fix(v3): record outbound mail only without queue
- 29b7dcf: fix(legacy): read one header field per lookup
- 498c83c: fix(admin): show readyz checks to operators only
- 4a24b81: fix(redis): time out stuck connects and commands
- adbf2ad: docs(bulk-events): mark the S3 keys required
- c9c6a9f: perf(queue): keep admin-read items in a partition
- 420655c: perf(dkim): canonicalize the body with Buffers
- 405275e: refactor(legacy): reuse core isDecision
- 32035aa: fix(deps): keep ipaddr.js, allow mailauth 8.x
- 1c573f4: fix(queue): treat a misshapen queue header as corrupt
- 552c87a: fix(kernel): keep a thrown PluginError failure
- 0bf63e9: fix(outbound): keep TLS-RPT results while sending
- 9d37f7f: fix(queue): reject a non-ASCII SRS hash cleanly
- dc51fa2: fix(http): drop the query from error log lines
- 93dae27: perf(smtp): join parse_body lines once
- fee505b: refactor(wire): drop dead TLS-failure re-attach
- 0a5035a: fix(mtahooks): end scanner delay on abort
- ad01c74: perf(mtahooks): decode and copy rawMessage once
- 0e85005: fix(metrics): stop event-loop lag drift
- 24a2354: fix: name the denied write and the owner fix
- 9c4c10c: perf(haraka): build the admin route table once
- 341e832: refactor(core): type diagnostics channel messages
- 5875904: fix(kernel): one plan per set of bindings
- 5ae5a56: test(metrics): drive lag test with a fake clock
- bdcc59f: fix(mtahooks): own scanners per server, as me
- b62862d: fix(kernel): report any invalid return as a crash
- efaf93b: refactor(queue): drop an unused SQLite statement
- a57175a: docs(outbound): describe what ShapingError covers
- 24a2354: feat: config check opens key files, tests dirs
- f39c1d6: fix(queue): keep shared objects in queued notes
- f043da0: docs(haraka): attach doc comments to their code
- f64903c: fix(smtp): count a replaced body in the budget
- ecb468b: fix(plugins): read v3 booleans one way
- 0303277: fix(tls): cache contexts per cert, not SNI name
- 1375b57: fix(sieve): :detail follows address resolution
- 5782e91: fix(clamav): free the body when a scan ends
- Updated dependencies [a00a2db]
- Updated dependencies [21da2bf]
- Updated dependencies [8cdbe88]
- Updated dependencies [b48b489]
  - @haraka/smtp@4.0.0-alpha.5
  - @haraka/message-index@4.0.0-alpha.4

## 4.0.0-alpha.12

### Patch Changes

- 6f348dd: fix(v3): kit reads host_list, fills auth_results
- 7bc0690: fix: refuse v3 smtp.ini [main] user and group
- e1c7e76: fix(core): bracket IPv6 in the listening line
- 5f59a98: fix: name each config check error's file once
- 5f59a98: fix: a config error at start is one line
- 405f39a: fix: refuse queue/smtp_bridge; no empty AUTH
- 6f348dd: feat: bundled v3 plugins from v3 master 15e2522
- 7bc0690: feat: warn at start when running as root
- 7faa477: fix: process title haraka, haraka worker <n>
- 6f348dd: fix(v3): plugins import v3 core by path

## 4.0.0-alpha.11

### Patch Changes

- 65695e1: fix(cli): one line for an unreadable install

## 4.0.0-alpha.10

### Patch Changes

- fea6d33: fix(outbound): long local parts reach v3 hooks
- 582470e: feat(smtp): accept long local parts in MAIL, RCPT
- 5d2a269: fix(core): local domains are own host names
- 5d2a269: feat(core): hostTitle names a page after its host

## 4.0.0-alpha.8

### Patch Changes

- 97ab747: fix(auth): answer 454 for a v3 plugin tempfail
- 8e85edf: fix: qmail-queue and quarantine decline once

## 4.0.0-alpha.7

### Patch Changes

- 72d8e32: build: stop installing haraka-plugin-syslog

## 4.0.0-alpha.6

### Patch Changes

- 1a2a07d: fix(auth_vpopmaild): answer 454 when vpopmaild is down
- 78c4bfd: fix(plugins): your npm plugin beats a built-in
- dfddcd6: fix: a v3 rcpt plugin that removes its recipient or an earlier one gets 451, or its own refusal (DENY, DENYSOFT, DENYDISCONNECT); the accepted recipients keep the message
- 32183e7: fix: accept RCPT TO:<Postmaster> (RFC 5321 §4.5.1), delivered to smtp.ini `postmaster`, else postmaster@ the first local domain; 451 when a rcpt plugin removes the recipient
- 29ad305: feat(cli): add the suite command `roles`
- 08ccbd4: docs(haraka): skipping the syslog install script

## 4.0.0-alpha.5

### Patch Changes

- b3f8d80: fix(docker): allow per-platform prebuilt addons

## 4.0.0-alpha.4

### Patch Changes

- 69256ce: feat: install v3's npm plugins with haraka
- 7652a2e: fix(v3): order legacyDefinition hooks by priority
- f2ad997: feat: test-fixtures 3.1 promise API
- ce4c7ed: fix(explain): bound kept decisions and changes
- 97eebdc: feat: v3 message_stream promise API
- 41218d8: fix: run beside v3 haraka in an install
- 7de72da: fix(smtp): add the invalid HELO result once
- 1e373c3: fix(config): a negative max_recipients refuses to start
- 69256ce: fix: show package names in haraka -o
- 69256ce: feat: name the npm package of a missing plugin
- 4e77537: fix(v3): run hooks in register_hook priority
- befa1ed: fix: DATA/BDAT after rejected RCPTs is not an error
- b8863c3: fix(smtp): count refused RCPTs toward RCPTMAX
- dbf9f5c: feat: read v3 connection.ini [max] rcpts
- 4e77537: fix(v3): run a hook registered after load
- c20b192: dep: @haraka/tld 2.1.1
- c4b851e: chore: drop v3 copies that need tls_socket
- 0a58dc7: fix: pipelined lines after DATA are not counted as errors
- Updated dependencies [5138868]
- Updated dependencies [befa1ed]
- Updated dependencies [b8863c3]
- Updated dependencies [0a58dc7]
  - @haraka/smtp@4.0.0-alpha.4
