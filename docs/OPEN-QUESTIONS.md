# Open questions

Questions about Haraka v4 that still need a decision. One entry each: what is open, the options, who decides. When
one is settled, delete its entry and put the reason in a code comment or README where the behaviour lives.

"Matt" is the v4 owner; "Matt Simerson" maintains the haraka org on GitHub and npm.

## Releasing only changed packages

`.github/workflows/release.yml` passes `independent: true` to haraka/.github's reusable `release.yml` and `publish.yml`,
which have no such input yet; both assume one version for every workspace. With `workspaces: true` and
`independent: true` they must:

- `release.yml`: skip the check that every workspace has the root's version; set `changed` when some non-private
  workspace's `<name>@<version>` is not on npm (`npm view <name>@<version> version` prints nothing); add an output
  `released`, a JSON object of those names and versions (`{"haraka":"4.0.0-alpha.4"}`), which the `docker` job reads;
  tag each `<name>@<version>` and make its GitHub release (prerelease for a version with `-`).
- `publish.yml`: publish only those workspaces (`npm publish --provenance --tag <tag> -w <name>`), each with the
  dist-tag of its own version (`next` for a prerelease) instead of the root's; publish `Haraka` only when `haraka` is
  among them; publish to GitHub Packages the workspaces not there yet.

- Options: add the input to haraka/.github; or publish from a job in this repo, which forks `publish.yml`.
- Decides: Matt Simerson.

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
