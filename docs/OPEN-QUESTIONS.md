# Open questions

Questions about Haraka v4 that still need a decision. One entry each: what is open, the options, who decides. When
one is settled, delete its entry and put the reason in a code comment or README where the behaviour lives.

"Matt" is the v4 owner; "Matt Simerson" maintains the haraka org on GitHub and npm.

## Open

### v3 hook priority

v4 runs a v3 plugin's hooks in `config/plugins` order and, inside one plugin, in registration order; the `priority`
argument of `register_hook` is logged and dropped (`legacyPluginDefinition` in
`packages/kernel/haraka/src/legacy/plugins.ts`). v3 sorts every hook list by priority across plugins (-100 first). A
v3 install whose plugins pass priorities can run them in a different order on v4.

- Options: honour priority inside one plugin only (pass it to its `HookRunner`) and document the cross-plugin
  difference in v3-to-v4.md; order kernel hooks by a priority taken from the binding; keep `config/plugins` order and
  document it.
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
