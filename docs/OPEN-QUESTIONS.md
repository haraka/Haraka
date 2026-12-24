# Open questions

Questions about Haraka v4 that still need a decision. One entry each: what is open, the options, who decides. When
one is settled, delete its entry and put the reason in a code comment or README where the behaviour lives.

"Matt" is the v4 owner; "Matt Simerson" maintains the haraka org on GitHub and npm.

## Open

### Who reviews the French

The French is written and reviewed by agent sessions against the glossary and style guide. Inlet-AP's own style guide is marked
"not reviewed by a Quebec reader", and the same applies here.

- Options: a Quebec reader reviews the UI catalog and the Tier 1 docs before 4.0.0; release French as machine-reviewed and say so.
- Decides: Matt.
- Decision: Open source community checks everything.

### Language of list notices

List notices go out in the list's `language` setting. A list whose members read both languages could send French and English
together, as Inlet-AP does for vendors.

- Options: one language per list; bilingual notices, French first, when the list language is `fr-CA`.
- Decides: Matt.
- Decision: Agreed.

### Default language per domain

The server default is one key, `i18n.ini [main] language`. A hosted install with domains in both languages needs a default
per domain (a directory schema step and an admin field).

- Options: server default only; add `domains.language`.
- Decides: Matt, later.
- Decision: Server default, overrideable at the domain level.

### French search operators

Search operators (`from:`, `to:`, `in:`, `has:`) stay English. A French user could also type `de:`, `à:`, `dans:`.

- Options: English only; French aliases.
- Decides: Matt, later.
- Decision: English only for now.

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
