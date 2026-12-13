# Open questions

Questions about Haraka v4 that still need a decision. One entry each: what is open, the options, who decides. When
one is settled, delete its entry and put the reason in a code comment or README where the behaviour lives.

"Matt" is the v4 owner; "Matt Simerson" maintains the haraka org on GitHub and npm.

## Open

### A local part over 64 octets at the SMTP listener

The v3 outbound hooks and `outbound.send_email` parse a queued address in postel mode (a local part up to 998
octets), so a sender this server's SRS forward rewrote is delivered. The listener still parses MAIL FROM and RCPT TO
strictly (`smtp/session.ts` `toAddress`): a bounce to that rewritten sender is refused `501 5.1.3` before
`srsLookup` runs, and so is mail from an ESP's long bounce address (Resend, SES). v3's outbound never parsed the
addresses its queue held; v3.5 accepts both at the listener only with `connection.ini [main] postel=true`, older v3
(address-rfc2821) did.

- Options: postel at the listener too (the RFC 5321 §4.5.3.1 sizes are the least a server must accept); postel for
  RCPT TO only; keep it strict.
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
