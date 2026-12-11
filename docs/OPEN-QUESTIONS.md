# Open questions

Questions about Haraka v4 that still need a decision. One entry each: what is open, the options, who decides. When
one is settled, delete its entry and put the reason in a code comment or README where the behaviour lives.

"Matt" is the v4 owner; "Matt Simerson" maintains the haraka org on GitHub and npm.

## Open

### @haraka/tld 2.1.0

@haraka/tld 2.1.0 reads `HARAKA_TLD_DIR` (haraka-tld#107): a writable directory for the public suffix list it refreshes
every 15 days. Without it, an install whose package directory the server cannot write (a global npm install owned by
root, run as another user) never refreshes the list and logs `PSL update check failed` each time. 2.1.0 also loads its
lists, and logs that with console.log, when imported; @haraka/net-utils imports it, so every `haraka` command prints
two lines before its own output. v4 stays on 2.0.1, as v3 core does.

- Options: ask haraka-tld to log its load only when asked (or not at import), then bump; bump now and set
  `HARAKA_LOGS_SUPPRESS` for commands before the CLI imports anything; stay on 2.0.1.
- Decides: Matt, with Matt Simerson for haraka-tld.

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
