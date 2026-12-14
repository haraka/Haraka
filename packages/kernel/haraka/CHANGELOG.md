# haraka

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
