# Open questions

Questions about Haraka v4 that still need a decision. One entry each: what is open, the options, who decides. When
one is settled, delete its entry and put the reason in a code comment or README where the behaviour lives.

"Matt" is the v4 owner; "Matt Simerson" maintains the haraka org on GitHub and npm.

## Package consolidation

### Cycles between published packages

`@haraka/smtp`, `@haraka/mailauth` and `@haraka/message-index` import `haraka/core`, and `haraka` depends on them;
`@haraka/sieve` imports `haraka-suite/store`, `/auth` and `/deliver`, and haraka-suite depends on it. npm installs each
cycle once, but `npm i @haraka/smtp` installs the whole MTA and `npm i @haraka/sieve` the whole suite.

- Options: keep it; move the types and helpers they need (`Reply`, `Session`, `MessageBody`, the store errors, …) into a
  small published contracts package they all depend on; or merge `smtp`, `mailauth` and `message-index` into haraka and
  `sieve` into haraka-suite.
- Decides: Matt.

### Service names in config/services

`config/services` still names the suite's protocol and web services by their former package names (`@haraka/imap`,
`@haraka/auth`, `@haraka/webmail`, …), which quickstart writes and installs keep; haraka-suite registers those names.

- Options: keep them; add short names (`imap`, `auth`, `webmail`) that quickstart writes, with the old ones as aliases.
- Decides: Matt.

## Deferred

Parked by Matt; not needed for 4.0.

### Password hash import

The directory verifies only its own scrypt hashes, and every account path (CLI, admin API, `[bootstrap] accounts`) takes
a plaintext password. Accounts moved from Dovecot (`{SHA512-CRYPT}`, `{BLF-CRYPT}`, `{ARGON2ID}`, `{SSHA512}`) or other
crypt(3)/bcrypt/argon2 stores need new passwords; LDAP-backed accounts keep working because LDAP binds.

- Options: accept these hashes on import and rehash to scrypt at the first login; keep plaintext-only import.
- Decides: Matt, later.

### Multi-host cluster test

The cluster test runs two servers in one process sharing Postgres and S3-compatible storage. No test runs several hosts
behind a load balancer.

- Options: a multi-container test in CI; a manual run on EC2 (`bench/ec2` can start the instances).
- Decides: Matt, later.
