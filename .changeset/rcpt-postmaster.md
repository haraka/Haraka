---
"haraka": patch
"haraka-suite": patch
---

fix: accept RCPT TO:<Postmaster> (RFC 5321 §4.5.1), delivered to smtp.ini `postmaster`, else postmaster@ the first local domain; 451 when a rcpt plugin removes the recipient
