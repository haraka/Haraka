# auth/flat_file

The `auth/flat_file` plugin allows you to create a file containing username and password combinations, and have relaying users authenticate from that file.

Note that passwords are stored in clear-text, so this may not be a great idea for large scale systems. However the plugin would be a good start for someone looking to implement authentication using some other form of auth.

**Security** - it is recommended to switch to [auth-encfile][url-authencflat] to protect your user credentials.

AUTH is offered only inside TLS: STARTTLS via the tls plugin, or an SMTPS listener.

## Configuration

Configuration is stored in `config/auth_flat_file.ini`.

- [core]methods

Authentication methods are listed in the `[core]methods` parameter. Authentification methods are comma separated. Currently supported methods are: `CRAM-MD5`, `PLAIN` and `LOGIN`.

- [core]constrain_sender: (default: true). For outbound messages (due to successful AUTH), constrain the envelope sender (MAIL FROM) to the same domain as the authenticated user. This setting, combined with `rate_rcpt_sender` in the [limit](https://github.com/haraka/haraka-plugin-limit) plugin can dramatically reduce the amount of backscatter and spam sent when an email account is compromised.

- [core]constrain_domain: (default: true). Users who log in without a domain (`bob`, not `bob@example.com`) may only send from a domain in [config/host_list](../../CoreConfig.md#host_list). Set false to let them send from any domain.

Example:

```ini
[core]
methods=PLAIN,LOGIN,CRAM-MD5
constrain_sender=true
```

Users are stored in the `[users]` section.

Example:

```ini
[users]
user1=password1
user@domain.com=password2
```

[url-authencflat]: https://github.com/AuspeXeu/haraka-plugin-auth-enc-file
