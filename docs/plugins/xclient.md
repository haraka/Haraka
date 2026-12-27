# xclient

Implements the [XCLIENT](http://www.postfix.org/XCLIENT_README.html) protocol.

Attribute values are decoded as xtext, so a relay must encode a literal `+` as `+2B`. Otherwise `LOGIN=user+2024` is read as `user 24`.

## configuration

- xclient.hosts

  A list of IP addresses, one per line that should be allowed to use the
  XCLIENT protocol. Localhost (127.0.0.1 or ::1) is allowed implicitly.
