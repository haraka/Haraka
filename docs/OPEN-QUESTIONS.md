# Open questions

Questions about Haraka v4 that still need a decision. One entry each: what is open, the options, who decides. When
one is settled, delete its entry and put the reason in a code comment or README where the behaviour lives.

"Matt" is the v4 owner; "Matt Simerson" maintains the haraka org on GitHub and npm.

## Open

### DSNs with 8-bit content

A DSN's text part is 7-bit (v3 #3647), but the returned message (RET=FULL), raw UTF-8 headers of the original, and
`message/global-delivery-status` can still hold 8-bit bytes. The DSN is queued without `BODY=8BITMIME`, so such a
report goes to a peer as 8-bit data it was not told about.

- Options: queue a DSN holding 8-bit bytes with `BODY=8BITMIME` (a peer without 8BITMIME then refuses it); return only
  7-bit-safe headers; leave it.
- Decides: Matt.

### AUTH before TLS on IMAP and POP3

SMTP now offers no SASL mechanism before TLS (v3 #3718), unless auth.ini `plaintext_without_tls`. IMAP and POP3 still
offer SCRAM-SHA-256 (and CRAM-MD5 when enabled) before TLS; only the plaintext mechanisms wait for it.

- Options: the same rule for every protocol (one check in the SASL service); keep SMTP only.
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
