The plugins bundled with Haraka v3 master at 15e2522 (haraka/Haraka#3755, MIT), unmodified: ES modules since
haraka/Haraka#3730. Their imports of v3 core (`../outbound/index.js`, `../outbound/queue.js`, `../connection.js`) get the
v3 layer's objects (src/v3/core-imports.ts). v4 finds a `config/plugins` name here after the install's own `plugins/` and
`node_modules/`, as v3 searched its core plugins dir last. A native plugin of the same name (`haraka/plugin-bundled`,
the server's built-ins) takes precedence. v3's own tests of these files run in test/v3/plugin-suites.test.ts.

Left out:

- `auth/auth_vpopmaild.js`: it wrote SMTP AUTH credentials into the vpopmaild line protocol unchecked, and a misspelt name such as `auth/./auth_vpopmaild` loaded it instead of the native port.
- `tls.js`: the native `tls` notice takes its name, and it needs v3's `tls_socket`, which v4 does not ship.
- `auth/auth_proxy.js`, `queue/smtp_forward.js`, `queue/smtp_proxy.js`: they need `tls_socket`; a misspelt name loaded them instead of the native port and failed the boot.
- `auth/auth_bridge.js`: it inherits `auth/auth_proxy`.
- `queue/smtp_bridge.js`: it copies the client's password into the transaction notes, which v4 stores with the queued
  mail. The name is refused at start (src/v3/fallbacks.ts).

Parity status of each: docs/reference/v3-plugin-parity.md.
