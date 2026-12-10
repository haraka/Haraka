The plugins bundled with Haraka v3.4.2 (c142f7d5, MIT), unmodified. v4 finds a `config/plugins` name here after the
install's own `plugins/` and `node_modules/`, as v3 searched its core plugins dir last. A native plugin of the same name
(`@haraka/plugin-bundled`, the server's built-ins) takes precedence.

Removed: `auth/auth_vpopmaild.js` (it wrote SMTP AUTH credentials into the vpopmaild line protocol unchecked; a
misspelt `config/plugins` name such as `auth/./auth_vpopmaild` loaded it instead of the native port). Parity status of each: docs/reference/v3-plugin-parity.md.
