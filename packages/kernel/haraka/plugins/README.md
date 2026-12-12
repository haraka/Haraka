The plugins bundled with Haraka v3.4.2 (c142f7d5, MIT), unmodified, except `rcpt_to.host_list_base.js` and
`rcpt_to.in_host_list.js`, which are v3's after haraka/Haraka#3719 (d10a6d5: a `^…$` entry in config/host_list is a
regex; config/host_list_regex is deprecated). v4 finds a `config/plugins` name here after the
install's own `plugins/` and `node_modules/`, as v3 searched its core plugins dir last. A native plugin of the same name
(`haraka/plugin-bundled`, the server's built-ins) takes precedence.

Removed: `auth/auth_vpopmaild.js` (it wrote SMTP AUTH credentials into the vpopmaild line protocol unchecked; a
misspelt `config/plugins` name such as `auth/./auth_vpopmaild` loaded it instead of the native port); `tls.js` (the native `tls` notice takes its name, and it needs v3's `tls_socket`,
which v4 does not ship); `auth/auth_proxy.js`, `auth/auth_bridge.js` (it inherits auth_proxy), `queue/smtp_forward.js`
and `queue/smtp_proxy.js` (they need `tls_socket` too; a misspelt name such as `auth/./auth_proxy` loaded them instead
of the native port and failed the boot). Parity status of each: docs/reference/v3-plugin-parity.md.
