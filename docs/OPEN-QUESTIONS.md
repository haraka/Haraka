# Open questions

Questions about Haraka v4 that still need a decision. One entry each: what is open, the options, who decides. When
one is settled, delete its entry and put the reason in a code comment or README where the behaviour lives.

"Matt" is the v4 owner; "Matt Simerson" maintains the haraka org on GitHub and npm.

## Open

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

### Files beyond version 1

Left out of the first release of [Files](guide/files.md): file versions, resumable and S3 multipart uploads (the largest
file is 5 GiB), public links, sharing a single file, listing and exporting files held under a legal hold, age policies for
files, and a separate files quota.

- Options: build each as its own piece of work; keep the limits and say so.
- Decides: Matt, later.
