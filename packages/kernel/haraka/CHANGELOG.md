# haraka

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
