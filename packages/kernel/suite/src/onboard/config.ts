import type { Infer, Shape } from '@haraka/config/schema'

/** `onboard.ini`: inputs to the DNS records and the doctor. Client host names and MTA-STS come from autoconfig.ini. */
export const onboardConfigShape = {
  main: {
    /** Inbound MX host names, in preference order; empty = config/me. */
    mx: 'list=',
    /** This server's public addresses: SPF `ip4:`/`ip6:`, the mail host's A/AAAA and the PTR check. */
    ipv4: 'list=',
    /** IPv6 addresses, as `ipv4`. */
    ipv6: 'list=',
    /** TTL of the DNS records onboard proposes and publishes. */
    ttl: { type: 'int', default: 3600, min: 60, max: 86_400 },
    /** Where DMARC and TLS-RPT aggregate reports go; empty = postmaster@<domain>. */
    report_address: 'string=',
  },
  spf: {
    /** `-all` (fail) or `~all` (softfail) for everything not listed. */
    all: 'enum:-all|~all=-all',
    /** Other senders for the domain (`include:` targets). */
    include: 'list=',
  },
  dmarc: {
    /** The published DMARC `p=`. */
    policy: 'enum:none|quarantine|reject=quarantine',
    /** `pct` is obsolete in DMARCbis (RFC 9989); only the policy, alignment and reports are published. */
    adkim: 'enum:r|s=r',
    /** SPF alignment: `r` relaxed, `s` strict. */
    aspf: 'enum:r|s=r',
  },
  dkim: {
    /** Algorithm of new DKIM keys. */
    algorithm: 'enum:rsa-sha256|ed25519-sha256=rsa-sha256',
    /** RSA key size of new DKIM keys. */
    bits: { type: 'int', default: 2048, min: 1024, max: 4096 },
    /** Key directory; empty = dkim_sign.ini `keys_dir` relative to the config directory. */
    dir: 'string=',
    /**
     * How long a replaced key's record stays published and the key cannot be deleted: mail signed before the switch
     * may wait in a queue (outbound.ini `max_age`, 5 days) before a receiver verifies it.
     */
    retire_after: 'duration=7d',
  },
  dane: {
    /** Publish TLSA `3 1 1` for each MX host (RFC 7672). Needs DNSSEC on the zone. */
    enabled: 'bool=false',
  },
  doctor: {
    /** Each DNS and network check of the doctor may take this long. */
    timeout: 'duration=5s',
    /** A public MX the doctor connects to on port 25, to tell whether outbound SMTP is blocked; empty = no probe. */
    port25_probe: 'string=gmail-smtp-in.l.google.com:25',
  },
  dns: {
    /**
     * Resolvers the DNS check asks, besides the zone's name servers, as `host` or `host:port` (UDP, TCP when
     * truncated). Empty = this machine's system resolvers, each asked on its own. A public resolver is asked only when
     * listed here.
     */
    check_resolvers: 'list=',
    /**
     * After a publish, and on a re-check that finds this server's resolver holding an old answer, this program clears
     * the written names from the resolver's cache: `<command> flush_zone <name>` (Unbound's `unbound-control`). Skipped
     * when the program is not installed; empty = never.
     */
    flush_command: 'string=unbound-control',
  },
  monitor: {
    /** Run the doctor for every hosted domain on a schedule; the admin UI warns from the latest reports. */
    enabled: 'bool=true',
    /** Between checks of one domain, ± 10 % jitter; at least 5 minutes. */
    interval: { type: 'duration', default: '1h', min: 300_000 },
  },
  dnsbl: {
    /**
     * Check the server's own sending addresses (`[main] ipv4` and `ipv6`, and the egress source addresses of
     * shaping.yaml pools while outbound shaping is on) against DNS blocklists; the admin UI warns and the operators get
     * a mail when an address becomes listed or delisted.
     */
    enabled: 'bool=true',
    /**
     * The blocklists: a default list's zone alone, or `<zone>:<families>:<listed>[:<clean>]`, families `v4`, `v6` or
     * `v4+v6`, the answers `|`-separated addresses or `first-last` ranges in 127.0.0.0/8 (`<clean>`: a reputation
     * list's good answers). Any other zone alone is IPv4, 127.0.0.2-127.0.0.254 listed.
     */
    lists:
      'list=zen.spamhaus.org,rep.mailspike.net,bl.spameatingmonkey.net,bl.ipv6.spameatingmonkey.net,bip.virusfree.cz,bl.blocklist.de,bl.spamcop.net,bl.score.senderscore.com',
    /** Between checks of one address, ± 10 % jitter; at least one hour. */
    interval: { type: 'duration', default: '24h', min: 3_600_000 },
    /**
     * A Spamhaus Data Query Service key: ZEN is then asked at `<key>.zen.dq.spamhaus.net`, which answers through any
     * resolver. Without one, Spamhaus refuses queries from public resolvers.
     */
    dqs_key: 'secret?',
  },
  publish: {
    /** Sealed DNS provider credentials and the ledger of published records; empty = `<config>/dns`. */
    dir: 'string=',
  },
  acme: {
    /** Get and renew TLS certificates from an ACME CA (Let's Encrypt) for the mail hosts. */
    enabled: 'bool=false',
    /** The ACME directory; the default is Let's Encrypt production. */
    directory_url: 'string=https://acme-v02.api.letsencrypt.org/directory',
    /** Contact address of the ACME account; empty: none. */
    email: 'string=',
    /** Certificates and the account key; empty = `<config>/acme`. */
    dir: 'string=',
    /**
     * A standalone HTTP-01 responder (`0.0.0.0:80`) when the shared listener is not on port 80; empty = none. Unused
     * when haraka's `http.ini [redirect]` listener is on: it serves the challenges.
     */
    listen: 'string=',
    /** Renew a certificate this many days before it expires. */
    renew_before_days: { type: 'int', default: 30, min: 1, max: 60 },
    /** No order for a name starts within the hour after this many failed ones; Let's Encrypt's own limit is 5. */
    max_failures_per_hour: { type: 'int', default: 3, min: 1, max: 5 },
  },
} as const satisfies Shape

export type OnboardConfig = Infer<typeof onboardConfigShape>
