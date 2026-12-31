/**
 * Every config file v4 reads, and where its keys are defined: the shapes (`@haraka/config/schema`) whose JSDoc
 * comments are the descriptions (the config reference, tools/docs-gen), or what a schema-less read takes. `config
 * check` validates each file against its shapes, and boot warns of keys none of them defines. test/docs-gen.test.ts
 * checks this list against the reads in the source and the fields of each shape.
 */

/**
 * The export `name` of `module`: a shape (or compiled schema); `at` mounts it under a section, where `<…>` stands for
 * any name. `schema` is the export the server loads the file with, when that is not the shape compiled as is.
 */
export interface ShapeRef {
  readonly module: string
  readonly name: string
  readonly at?: string
  readonly schema?: string
}

/** `[section, key]`; `<…>` in either stands for any name. */
export type KeyPattern = readonly [section: string, key: string]

/** A read without a config DSL shape: a raw read, or a schema of its own. `keys`: the keys it takes in a file with shapes. */
export interface OtherRead {
  readonly source: string
  readonly about: string
  readonly keys?: readonly KeyPattern[]
}

/** Keys a v3 config may set that v4 does not use: not a typo, so `config check` notes them. */
export interface V3Setting {
  readonly keys: readonly KeyPattern[]
  /** Why v4 does not need them, or what replaces them. */
  readonly v4: string
}

/**
 * `always`: read at every start. `services`: the `config/services` names that read it. A plugin reads the file of its
 * definition's `config`. Only `v3`: a v3 plugin's file v4 does not read; `config check` notes its keys.
 */
export interface ConfigFile {
  readonly file: string
  readonly always?: true
  readonly services?: readonly string[]
  readonly shapes?: readonly ShapeRef[]
  readonly other?: readonly OtherRead[]
  readonly v3?: readonly V3Setting[]
}

const HARAKA = 'packages/kernel/haraka/src/config.ts'
const SUITE = 'packages/kernel/suite/src'
const main = (...keys: string[]): KeyPattern[] => keys.map((key) => ['main', key])
const anyKey = (...sections: string[]): KeyPattern[] => sections.map((section) => [section, '<key>'])
const MAILAUTH_SHAPES: readonly ShapeRef[] = [
  { module: 'haraka/mailauth', name: 'authConfigShape' },
  { module: 'haraka/mailauth', name: 'skipShape', at: 'skip' },
]
/** A v3 npm plugin's own keys in the file of the native check that runs when that plugin is not installed. */
const v3Plugin = (name: string, keys: readonly KeyPattern[], instead: string): V3Setting => ({
  keys,
  v4: `read by haraka-plugin-${name}, which runs as in v3 when installed; without it, v4's native ${name} ${instead}`,
})
const mailauthCheck = (file: string, v3?: V3Setting): ConfigFile => ({
  file,
  shapes: MAILAUTH_SHAPES,
  ...(v3 && { v3: [v3] }),
})
const bundled = (file: string, source: string): ConfigFile => ({
  file,
  other: [{ source, about: "v3's keys and defaults, through the plugin's own schema: see the package README." }],
})

export const CONFIG_FILES: readonly ConfigFile[] = [
  {
    file: 'smtp.ini',
    always: true,
    shapes: [
      { module: 'haraka/config', name: 'smtpShape' },
      { module: 'haraka/config', name: 'listenerShape', at: 'listener:<name>' },
    ],
    other: [
      {
        source: HARAKA,
        about:
          "v3's `[main] listen`, `port`, `listen_host`, `smtps_port`, `inactivity_timeout` and `force_shutdown_timeout`, read for the keys above when they are unset (v3-to-v4.md, Config mapping).",
        keys: main('listen', 'port', 'listen_host', 'smtps_port', 'inactivity_timeout', 'force_shutdown_timeout'),
      },
      {
        source: HARAKA,
        about: "v3's `[main] user` and `group`, which refuse the start: v4 does not drop privileges.",
        keys: main('user', 'group'),
      },
    ],
    v3: [
      {
        keys: main('daemonize', 'daemon_log_file', 'daemon_pid_file'),
        v4: 'v4 runs in the foreground under systemd or another supervisor, and logs to stdout',
      },
      { keys: main('graceful_shutdown'), v4: 'SIGTERM and SIGINT always drain' },
      { keys: main('ignore_bad_plugins'), v4: 'a plugin that fails to load stops the start; `config check` names it' },
      { keys: main('public_ip'), v4: 'v4 does not look up or keep a public address' },
    ],
  },
  {
    file: 'connection.ini',
    always: true,
    shapes: [{ module: 'haraka/config', name: 'connectionShape' }],
    v3: [
      { keys: main('smtputf8'), v4: 'SMTPUTF8 is always offered' },
      {
        keys: main('strict_rfc1869'),
        v4: "MAIL and RCPT take v3's lenient forms (spaces after the colon, a path without brackets)",
      },
      { keys: main('strict_esmtp_params'), v4: 'an unknown MAIL or RCPT parameter always gets 555' },
      {
        keys: [
          ['haproxy', 'enabled'],
          ['haproxy', 'hosts'],
        ],
        v4: 'smtp.ini `[listener:<name>] proxy` and `proxy_trusted`',
      },
      { keys: [['headers', 'max_lines']], v4: 'at most 1 MiB of header block is parsed, the rest is body' },
      { keys: [['max', 'mime_parts']], v4: 'v4 does not count MIME parts' },
      { keys: [['uuid', 'deny_chars']], v4: 'deny replies carry no session id; `banner_chars` still sets the banner' },
    ],
  },
  {
    file: 'tls.ini',
    always: true,
    shapes: [
      { module: 'haraka/config', name: 'tlsShape', schema: 'tlsSchema' },
      { module: 'haraka/outbound', name: 'v3TlsIniShape' },
    ],
    other: [
      {
        source: 'packages/kernel/suite/src/onboard/service.ts',
        about: '`[main] cert`, the certificate an MX host presents when ACME has none for it.',
      },
      {
        source: HARAKA,
        about: "v3's `[main] requestOCSP` and `enableOCSPStapling`, read as `ocsp_stapling` when that is unset.",
        keys: main('requestOCSP', 'enableOCSPStapling'),
      },
    ],
    v3: [
      { keys: [['main', 'minVersion']], v4: '`[main] min_version`' },
      { keys: [['outbound', 'minVersion']], v4: 'outbound.ini `[tls] min_version`' },
      { keys: [['outbound', 'ca']], v4: 'outbound.ini `[tls] ca`' },
      { keys: main('no_starttls_ports'), v4: 'smtp.ini `[listener:<name>] tls = none`' },
      {
        keys: ['main', 'outbound'].flatMap((s) =>
          ['dhparam', 'ciphers', 'honorCipherOrder'].map((k) => [s, k] as const),
        ),
        v4: "Node's ciphers and order, with ECDHE key exchange",
      },
      {
        keys: [
          ...main('rejectUnauthorized', 'requestCert', 'requireAuthorized', 'mutual_tls'),
          ['outbound', 'rejectUnauthorized'],
          ['outbound', 'requestCert'],
        ],
        v4: 'clients are not asked for a certificate; outbound verification is outbound.ini `[tls] mode = verify`',
      },
      { keys: anyKey('no_tls_hosts'), v4: 'every client of a `starttls` listener is offered STARTTLS' },
      {
        keys: anyKey('mutual_auth_hosts', 'mutual_auth_hosts_exclude'),
        v4: 'one client certificate for all hosts: outbound.ini `[tls] key`, `cert`',
      },
      {
        keys: ['disable_for_failed_hosts', 'host', 'port', 'db', 'disable_expiry', 'disable_inbound_expiry'].map(
          (key) => ['redis', key] as const,
        ),
        v4: 'v4 does not remember hosts that failed STARTTLS',
      },
    ],
  },
  {
    file: 'http.ini',
    always: true,
    shapes: [{ module: 'haraka/config', name: 'httpShape' }],
    v3: [
      { keys: main('listen'), v4: '`[main] host`, `port`' },
      { keys: main('docroot'), v4: 'v4 serves no directory; the admin UI and webmail are services' },
    ],
  },
  {
    file: 'queue.ini',
    always: true,
    shapes: [{ module: 'haraka/config', name: 'queueShape' }],
    other: [
      {
        source: 'packages/kernel/haraka/src/suppression/service.ts',
        about: '`[main] store` and `[postgres] url`, the defaults of suppression.ini `store = auto`.',
      },
    ],
  },
  {
    file: 'redis.ini',
    always: true,
    shapes: [{ module: 'haraka/redis', name: 'redisConfigShape', schema: 'redisConfigSchema' }],
    v3: [
      {
        keys: anyKey('pubsub'),
        v4: 'v4 has no pub/sub service for plugins',
      },
      {
        keys: ['path', 'tls', 'connectTimeout', 'noDelay', 'keepAlive', 'reconnectStrategy'].flatMap((key) => [
          ['server', key] as const,
          ['opts', key] as const,
        ]),
        v4: 'the connection is plain TCP to `host` and `port`; it times out after five seconds and reconnects with a growing delay',
      },
    ],
  },
  { file: 'log.ini', always: true, shapes: [{ module: 'haraka/config', name: 'logShape', schema: 'logSchema' }] },
  {
    file: 'me',
    always: true,
    other: [{ source: HARAKA, about: "One line: the server's host name. Default: the OS host name." }],
  },
  {
    file: 'services',
    always: true,
    other: [
      {
        source: HARAKA,
        about:
          'One service per line, started in order. Default: `smtp` and `outbound` (a v3 install). A name is a built-in service or an installed package that exports a service factory.',
      },
    ],
  },
  {
    file: 'plugins',
    always: true,
    other: [
      {
        source: 'packages/kernel/haraka/src/cli.ts',
        about:
          'One plugin per line, in hook order; `[listener:<name>]` lines scope the plugins after them to a listener. `[tenant:<id>]`, `[domain:<name>]` and `[account:<id>]` take only plugins whose hooks are local delivery ones (`deliver_*`); start and `config check` refuse others, and `[sender:]`. Native and v3 plugins mix.',
      },
    ],
  },
  {
    file: 'plugin_timeout',
    always: true,
    other: [
      { source: HARAKA, about: 'v3: one line, seconds. Read as smtp.ini `[main] plugin_timeout` when that is unset.' },
    ],
  },
  {
    file: 'xclient.hosts',
    always: true,
    other: [
      {
        source: 'packages/kernel/haraka/src/create-server.ts',
        about: 'v3: one address or CIDR per line allowed to send XCLIENT, added to smtp.ini `[xclient] hosts`.',
      },
    ],
  },
  {
    file: 'host_list',
    always: true,
    other: [
      {
        source: 'packages/kernel/haraka/src/domains.ts',
        about:
          'The local domains, one per line, with smtp.ini `[main] host_list`, when no directory service is installed. An entry `^…$` is a case-insensitive regex; an invalid one is logged and skipped. Reloaded on change.',
      },
    ],
  },
  {
    file: 'host_list_regex',
    always: true,
    other: [
      {
        source: 'packages/kernel/haraka/src/domains.ts',
        about: 'v3, deprecated: one regex per line, anchored as a whole; move them into host_list as `^…$` entries.',
      },
    ],
  },
  {
    file: '<service>.ini',
    shapes: [{ module: 'haraka/config', name: 'serviceListenerShape', at: 'listener:<name>' }],
  },
  {
    file: 'outbound.ini',
    services: ['outbound'],
    shapes: [{ module: 'haraka/outbound', name: 'outboundConfigShape', schema: 'outboundConfigSchema' }],
    other: [
      {
        source: 'packages/kernel/haraka/src/outbound/config.ts',
        about:
          "v3's `[main]` keys, read for the v4 keys they map to when those are unset (v3-to-v4.md, Config mapping).",
        keys: main(
          'disabled',
          'concurrency_max',
          'inet_prefer',
          'tls',
          'enable_tls',
          'connect_timeout',
          'pool_timeout',
          'temp_fail_intervals',
          'maxTempFailures',
        ),
      },
    ],
    v3: [
      { keys: main('received_header'), v4: 'v4 outbound adds no Received field' },
      { keys: main('always_split'), v4: 'v4 queues one item per destination domain' },
      {
        keys: main('pool_concurrency_max'),
        v4: '`[main] max_connections` and `max_per_destination` bound connections',
      },
    ],
  },
  {
    file: 'shaping.yaml',
    other: [
      {
        source: 'packages/kernel/haraka/src/outbound/service.ts',
        about:
          'Traffic shaping per destination: see the `haraka/outbound` README section (`haraka shaping import kumo` writes one).',
      },
    ],
  },
  {
    file: 'shaping.json',
    other: [
      {
        source: 'packages/kernel/haraka/src/outbound/service.ts',
        about: 'shaping.yaml as JSON; both load, in this order.',
      },
    ],
  },
  {
    file: 'bounce_rules.yaml',
    other: [
      {
        source: 'packages/kernel/haraka/src/outbound/service.ts',
        about: 'Operator bounce rules, tried before the shipped packs: see the `haraka/outbound` README section.',
      },
    ],
  },
  {
    file: 'bounce_rules.json',
    other: [{ source: 'packages/kernel/haraka/src/outbound/service.ts', about: 'bounce_rules.yaml as JSON.' }],
  },
  {
    file: 'dkim_sign.ini',
    services: ['outbound', 'dkim-keys', 'deliver'],
    shapes: [{ module: 'haraka/outbound', name: 'dkimSignConfigShape' }],
  },
  {
    file: 'deliver.ini',
    services: ['deliver'],
    shapes: [{ module: 'haraka-suite/config', name: 'deliverSchema' }],
    other: [
      {
        source: 'packages/kernel/haraka/src/create-server.ts',
        about: '`[srs] secret`: SRS rewrites the senders of forwarded mail with it; unset: no SRS.',
        keys: [['srs', 'secret']],
      },
    ],
  },
  {
    file: 'store.ini',
    services: ['store', 'dav', 'jmap'],
    shapes: [
      { module: 'haraka-suite/config', name: 'storeShape' },
      { module: 'haraka-suite/store', name: 'storeConfigShape' },
      { module: 'haraka-suite/config', name: 'packConfigShape', at: 'pack' },
    ],
    other: [
      {
        source: `${SUITE}/store-service.ts`,
        about: '`[<driver>]`: the options of a store driver a plugin registers, by its name.',
        keys: [['<driver>', '<key>']],
      },
    ],
  },
  {
    file: 'files.ini',
    services: ['store'],
    shapes: [{ module: 'haraka-suite/config', name: 'filesConfigShape' }],
  },
  { file: 'lists.ini', services: ['lists'], shapes: [{ module: 'haraka-suite/config', name: 'listsSchema' }] },
  {
    file: 'dmarc_reports.ini',
    services: ['auth', 'deliver', 'store'],
    shapes: [{ module: 'haraka-suite/config', name: 'dmarcReportsShape' }],
  },
  {
    file: 'retention.ini',
    services: ['store'],
    shapes: [{ module: 'haraka-suite/config', name: 'retentionConfigShape' }],
  },
  {
    file: 'backup.ini',
    services: ['store'],
    shapes: [{ module: 'haraka-suite/config', name: 'backupConfigShape' }],
  },
  {
    file: 'bulk-events.ini',
    services: ['bulk-events'],
    shapes: [{ module: 'haraka/bulk-events', name: 'bulkEventsShape' }],
  },
  {
    file: 'bulk-inject.ini',
    services: ['bulk-inject'],
    shapes: [{ module: 'haraka/bulk-inject', name: 'bulkInjectSchema' }],
    other: [
      {
        source: `${SUITE}/bulk-inject-service.ts`,
        about:
          '`[token:<name>]`: one API token each, with `secret_sha256`, `tenant`, `domains`, `pools`, `rate`; read on each request.',
        keys: ['secret_sha256', 'tenant', 'domains', 'pools', 'rate'].map((key) => ['token:<name>', key] as const),
      },
    ],
  },
  {
    file: 'imap.ini',
    services: ['imap', 'deliver'],
    shapes: [{ module: 'haraka-suite/config', name: 'imapConfigShape' }],
  },
  {
    file: 'pop3.ini',
    services: ['pop3'],
    shapes: [{ module: 'haraka-suite/config', name: 'pop3ConfigShape' }],
  },
  {
    file: 'jmap.ini',
    services: ['jmap'],
    shapes: [{ module: 'haraka-suite/config', name: 'jmapConfigShape' }],
  },
  {
    file: 'managesieve.ini',
    services: ['managesieve'],
    shapes: [{ module: 'haraka-suite/config', name: 'managesieveConfigShape' }],
  },
  { file: 'mcp.ini', services: ['mcp'], shapes: [{ module: 'haraka-suite/config', name: 'mcpConfigShape' }] },
  {
    file: 'dav.ini',
    services: ['dav', 'store'],
    shapes: [{ module: 'haraka-suite/config', name: 'davConfigShape' }],
  },
  {
    file: 'auth.ini',
    services: ['auth', 'onboard'],
    shapes: [{ module: 'haraka-suite/auth', name: 'authConfigShape' }],
    other: [
      {
        source: HARAKA,
        about:
          '`[main] plaintext_without_tls`, also without the `auth` service: every SMTP auth plugin (native and v3) offers and accepts AUTH before STARTTLS.',
        keys: main('plaintext_without_tls'),
      },
    ],
  },
  { file: 'ban.ini', services: ['auth'], shapes: [{ module: 'haraka/ban', name: 'banConfigShape' }] },
  {
    file: 'admin.ini',
    services: ['admin-ui'],
    shapes: [{ module: 'haraka-suite/config', name: 'adminConfigShape' }],
  },
  {
    file: 'i18n.ini',
    services: ['auth'],
    shapes: [{ module: 'haraka-suite/config', name: 'i18nConfigShape' }],
  },
  {
    file: 'webmail.ini',
    services: ['webmail'],
    shapes: [{ module: 'haraka-suite/config', name: 'webmailConfigShape' }],
  },
  {
    file: 'autoconfig.ini',
    services: ['autoconfig'],
    shapes: [{ module: 'haraka-suite/config', name: 'autoconfigConfigShape' }],
  },
  {
    file: 'onboard.ini',
    services: ['onboard', 'dkim-keys'],
    shapes: [{ module: 'haraka-suite/config', name: 'onboardConfigShape' }],
  },
  { file: 'otel.ini', services: ['otel'], shapes: [{ module: '@haraka/otel', name: 'otelConfigShape' }] },
  {
    file: 'suppression.ini',
    services: ['suppression'],
    shapes: [{ module: 'haraka/suppression', name: 'suppressionShape' }],
  },
  mailauthCheck(
    'spf.ini',
    v3Plugin(
      'spf',
      [...main('lookup_timeout', 'dns_timeout'), ...anyKey('relay', 'defer', 'defer_relay', 'deny', 'deny_relay')],
      'check runs',
    ),
  ),
  {
    file: 'dkim.ini',
    shapes: [
      ...MAILAUTH_SHAPES,
      { module: 'haraka/mailauth', name: 'dkimV3SignShape', at: 'sign' },
      { module: 'haraka/mailauth', name: 'dkimV3CanonShape', at: 'canon' },
    ],
    v3: [v3Plugin('dkim', [...main('headers_to_sign', 'body_canon'), ...anyKey('verify')], 'check verifies')],
  },
  mailauthCheck('dmarc.ini'),
  {
    file: 'arc.ini',
    services: ['deliver'],
    shapes: [...MAILAUTH_SHAPES, { module: 'haraka/mailauth', name: 'arcSealShape', at: 'seal' }],
    v3: [
      v3Plugin(
        'arc',
        main(
          'enabled',
          'domain',
          'selector',
          'selector_env',
          'private_key',
          'private_key_env',
          'authserv_id',
          'seal_relayed',
          'add_authentication_results',
        ),
        'check verifies; with `[seal] domain` relayed mail (`[seal] relayed`, the `arc_seal` note) and the mail delivery forwards are sealed with its DKIM key',
      ),
    ],
  },
  {
    file: 'mailauth.yaml',
    v3: [
      v3Plugin('mailauth', [['dns', 'maxLookups']], "checks stop SPF at RFC 7208's 10 DNS lookups"),
      v3Plugin(
        'mailauth',
        main('minBitLength'),
        'checks take `[main] min_bits` of spf.ini, dkim.ini, dmarc.ini and arc.ini',
      ),
    ],
  },
  {
    file: 'auth_results.ini',
    shapes: [
      { module: 'haraka/mailauth', name: 'authResultsConfigShape' },
      { module: 'haraka/mailauth', name: 'skipShape', at: 'skip' },
    ],
  },
  { file: 'junk.ini', shapes: [{ module: 'haraka/mailauth', name: 'junkConfigShape' }] },
  {
    file: 'rspamd.ini',
    shapes: [{ module: 'haraka/rspamd', name: 'rspamdConfigShape' }],
    v3: [
      v3Plugin('rspamd', main('host', 'port', 'scheme', 'path', 'unix_socket'), 'check takes `[main] url`'),
      v3Plugin(
        'rspamd',
        [
          ...main('add_headers', 'always_add_headers', 'subject'),
          ...anyKey(
            'tls',
            'auth',
            'request',
            'request_headers',
            'dkim',
            'header',
            'check',
            'reject',
            'soft_reject',
            'defer',
            'rewrite_subject',
            'rmilter_headers',
            'smtp_message',
            'spambar',
          ),
        ],
        'check applies the headers and action Rspamd returns',
      ),
    ],
  },
  { file: 'clamav.ini', shapes: [{ module: 'haraka/config', name: 'clamavConfigShape' }] },
  {
    file: 'external.ini',
    shapes: [
      { module: 'haraka/config', name: 'milterSection', at: 'milter.<name>' },
      { module: 'haraka/config', name: 'policySection', at: 'policy.<name>' },
      { module: 'haraka/config', name: 'mtaHooksShape', at: 'mtahooks.<label>' },
    ],
    other: [
      {
        source: 'packages/kernel/haraka/src/external/config.ts',
        about:
          '`grant[]` in an `[mtahooks.<label>]` section: one property grant per line, `/path [values=a|b] [max=N] [relax]`.',
        keys: [['mtahooks.<label>', 'grant']],
      },
    ],
  },
  {
    file: 'footer.ini',
    shapes: [
      { module: 'haraka/config', name: 'footerShape', at: 'main' },
      { module: 'haraka/config', name: 'footerShape', at: 'domain:<domain>' },
    ],
  },
  bundled('toobusy.maxlag', 'packages/kernel/haraka/src/plugin-bundled/toobusy.ts'),
  bundled('smtp_forward.ini', 'packages/kernel/haraka/src/plugin-bundled/smtp-forward.ts'),
  bundled('smtp_proxy.ini', 'packages/kernel/haraka/src/plugin-bundled/smtp-proxy.ts'),
  bundled('lmtp.ini', 'packages/kernel/haraka/src/plugin-bundled/lmtp.ts'),
  bundled('auth_flat_file.ini', 'packages/kernel/haraka/src/plugin-bundled/flat-file.ts'),
  bundled('auth_proxy.ini', 'packages/kernel/haraka/src/plugin-bundled/auth-proxy.ts'),
  bundled('smtp_bridge.ini', 'packages/kernel/haraka/src/plugin-bundled/auth-proxy.ts'),
  bundled('auth_vpopmaild.ini', 'packages/kernel/haraka/src/plugin-bundled/vpopmaild.ts'),
]
