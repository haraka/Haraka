# rcpt_to.in_host_list

This plugin is the mainstay of an inbound Haraka server. It should list the
domains that are local to the host. Mails that have RCPT TO not matching
a host in the given list will be passed onto other rcpt hooks. If no rcpt
hook accepts the connection, it will be rejected.

## Configuration

- host_list

  The domains that are local to this server, one per line. An entry made only
  of letters, digits, `.`, `-` and `_` (or an address literal such as
  `[192.0.2.1]`) is a domain name and matches exactly. Any other entry is a
  case-insensitive regex, anchored with `^…$`:

  ```
  example.com
  .*\.example\.net
  mx[0-9]+\.example\.org
  ```

  An invalid regex is logged and skipped.

- host_list_regex

  Deprecated: move its entries into `host_list`. It is still read, and each
  of its entries is a regex, even one that looks like a domain name.

- host_list.anti_spoof

  When enabled, this will cause Haraka to reject any MAIL FROM where
  the host appears within the host list but the connected host is not
  a relay, e.g. connection.relaying is not set either by SMTP AUTH or
  another plugin like 'relay'.

## Relaying

This plugin checks to see if the MAIL FROM domain is local. When
connection.relaying is detected (haraka -h relay) and the MAIL FROM domain is
local, this plugin will vouch for any RCPT. This limits relaying users to
sending from local domains, which is much safer than letting relay clients
send from any domain.
