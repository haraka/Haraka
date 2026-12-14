# haraka-suite

## 4.0.0-alpha.12

### Patch Changes

- 5187a8e: fix(arc): log ARC sealing once per process
- 71a6478: feat(mcp): --user and --password-file for sudo
- ad90f39: fix(auth): user add prints one line
- 01f1683: fix(auth): one-line output for role, enable, domain
- Updated dependencies [6f348dd]
- Updated dependencies [7bc0690]
- Updated dependencies [e1c7e76]
- Updated dependencies [5f59a98]
- Updated dependencies [5f59a98]
- Updated dependencies [405f39a]
- Updated dependencies [6f348dd]
- Updated dependencies [7bc0690]
- Updated dependencies [7faa477]
- Updated dependencies [6f348dd]
  - haraka@4.0.0-alpha.12

## 4.0.0-alpha.11

### Patch Changes

- 65695e1: fix(auth): say a re-added user already exists
- 2b2da93: fix(onboard): name a null MX in the DNS check
- 0292ab3: fix(lists): homepage shows the full address, wider
- bd48c0e: fix(onboard): name a null MX in the DNS preview
- b667453: fix(quickstart): point at the service setup
- b667453: fix(quickstart): bind :: when an --ip is IPv6
- b667453: fix(docker): put haraka-suite on PATH
- 65695e1: fix(cli): one line for an unreadable install
- Updated dependencies [65695e1]
  - haraka@4.0.0-alpha.11

## 4.0.0-alpha.10

### Patch Changes

- Updated dependencies [fea6d33]
- 490a189: fix(admin-ui): show which lists have held posts
- dc80bbd: fix(bundle): quickstart pins no display name
- 0a6dedb: fix(webmail): show the tab badge while hidden
- d503c0d: fix(admin-ui): title follows the request's host
- d503c0d: fix(webmail): title follows the request's host
- 9ed6d1b: fix(auth): OAuth pages name the request's host
- 9ed6d1b: fix(mcp): resource_name is the request's host
- Updated dependencies [582470e]
- Updated dependencies [5d2a269]
- Updated dependencies [5d2a269]
  - haraka@4.0.0-alpha.10

## 4.0.0-alpha.8

### Patch Changes

- 276b7dc: feat(lists): read held posts in the admin UI
- 8fa1072: feat(webmail): new-mail badge in the tab
- b4c90c6: feat(admin-ui): to-do red dots in nav and webmail
- Updated dependencies [97ab747]
- Updated dependencies [8e85edf]
  - haraka@4.0.0-alpha.8

## 4.0.0-alpha.7

### Patch Changes

- Updated dependencies [72d8e32]
  - haraka@4.0.0-alpha.7

## 4.0.0-alpha.6

### Patch Changes

- 32183e7: fix: accept RCPT TO:<Postmaster> (RFC 5321 §4.5.1), delivered to smtp.ini `postmaster`, else postmaster@ the first local domain; 451 when a rcpt plugin removes the recipient
- 29ad305: feat(auth): role addresses for every new domain
- Updated dependencies [1a2a07d]
- Updated dependencies [78c4bfd]
- Updated dependencies [dfddcd6]
- Updated dependencies [32183e7]
- Updated dependencies [29ad305]
- Updated dependencies [08ccbd4]
  - haraka@4.0.0-alpha.6

## 4.0.0-alpha.5

### Patch Changes

- Updated dependencies [b3f8d80]
  - haraka@4.0.0-alpha.5

## 4.0.0-alpha.4

### Patch Changes

- 5807c74: fix(lmtp): refuse recipients past max_recipients
- c20b192: dep: @haraka/tld 2.1.1
- Updated dependencies [69256ce]
- Updated dependencies [7652a2e]
- Updated dependencies [5138868]
- Updated dependencies [f2ad997]
- Updated dependencies [ce4c7ed]
- Updated dependencies [97eebdc]
- Updated dependencies [41218d8]
- Updated dependencies [7de72da]
- Updated dependencies [1e373c3]
- Updated dependencies [69256ce]
- Updated dependencies [69256ce]
- Updated dependencies [4e77537]
- Updated dependencies [befa1ed]
- Updated dependencies [b8863c3]
- Updated dependencies [dbf9f5c]
- Updated dependencies [4e77537]
- Updated dependencies [c20b192]
- Updated dependencies [c4b851e]
- Updated dependencies [0a58dc7]
  - haraka@4.0.0-alpha.4
  - @haraka/smtp@4.0.0-alpha.4
  - @haraka/sieve@4.0.0-alpha.4
