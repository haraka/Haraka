# Open questions

Questions about Haraka v4 that still need a decision. One entry each: what is open, the options, who decides. When
one is settled, delete its entry and put the reason in a code comment or README where the behaviour lives.

"Matt" is the v4 owner; "Matt Simerson" maintains the haraka org on GitHub and npm.

## Open

### v3's bundled npm plugins after an upgrade

Haraka v3 installs `haraka-plugin-access`, `helo.checks`, `dns-list`, `relay`, `karma` and the rest of its
`optionalDependencies`; v4's `haraka` depends on none of them. Replacing a global v3 with `npm i -g haraka@4` removes
them, and v4 stops at boot with `plugin access not found in <dir>/plugins or node_modules`. The v3 upgrade test
installs v3 as a dependency of its install, which keeps them.

- Options: `haraka` lists the same `optionalDependencies`; v3-to-v4.md tells users to
  `npm i haraka-plugin-<name>` in the install first; the not-found error names the package to install.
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
