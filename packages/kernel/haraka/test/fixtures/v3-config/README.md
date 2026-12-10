# A v3 config

`config/` is Haraka v3.4.2's `config/` (MIT) with every commented-out setting of smtp.ini, connection.ini, tls.ini,
http.ini, outbound.ini and log.ini enabled, plus the shipped spf.ini, dkim.ini, arc.ini and rspamd.ini of
haraka-plugin-spf 2.0.1, haraka-plugin-dkim 2.0.0, haraka-plugin-arc 1.0.0 and haraka-plugin-rspamd 2.0.0 (all MIT) with
their settings enabled. config/plugins lists those four plugins; the npm packages are not installed, so v4's native
checks of those names run. config/mailauth.yaml is the shipped one of haraka-plugin-mailauth 1.1.1 (MIT), v3's SPF,
DKIM, DMARC, ARC and BIMI plugin; config/plugins leaves it out, as v4 has no plugin of that name.
