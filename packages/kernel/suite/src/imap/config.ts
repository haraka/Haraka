import type { Infer, Shape } from '@haraka/config/schema'

/** `imap.ini` (08 §3, §7). Listener sections are `[listener:<name>]` in the daemon; library mode passes an array. */
export const imapConfigShape = {
  main: {
    /** Advertise IMAP4rev2 next to IMAP4rev1. */
    rev2: 'bool=true',
    /** LOGINDISABLED until TLS (06 M16). */
    login_requires_tls: 'bool=true',
    /** The text of the `* OK` greeting. */
    greeting: 'string=Haraka IMAP ready',
    /** RFC 9698 JMAPACCESS: the JMAP session URL (`https://mail.example.com/.well-known/jmap`); unset hides it. */
    jmap_url: 'string?',
    /** RFC 6785 §3.1 IMAPSIEVE capability URL (`sieve://host[:port]`); unset defaults to `sieve://<hostname>`. */
    sieve_url: 'string?',
  },
  listener: {
    /** STARTTLS listener, `[address]:port`; a bracketed comma-separated list binds each address; empty: off. */
    imap: 'string=[::]:143',
    /** Implicit TLS listener (RFC 8314); empty: off. */
    imaps: 'string=[::]:993',
  },
  /** RFC 2342 prefixes of other users' and shared accounts (docs/reference/sharing.md). */
  namespace: {
    /** Prefix of other users' mailboxes. */
    other: 'string=Other Users',
    /** Prefix of shared mailboxes. */
    shared: 'string=Shared Folders',
  },
  /** The bounds keep each value in a range where one command stays cheap in memory and CPU. */
  limits: {
    /** Longest command line, literals excluded (RFC 7162 §4: at least 8192 octets). */
    max_line: { type: 'bytes', default: '64KB', min: 8192, max: 1024 * 1024 },
    /** Largest non-synchronizing literal when LITERAL+ is disabled (LITERAL-, RFC 7888: at most 4096). */
    max_non_sync_literal: { type: 'bytes', default: '4096', min: 0, max: 4096 },
    /** Largest message APPEND takes (the APPENDLIMIT capability). */
    append_limit: 'bytes=50MB',
    /** Literals per command (MULTIAPPEND). */
    max_literals: { type: 'int', default: 64, min: 1, max: 1000 },
    /** Parenthesis nesting depth of a command. */
    max_nesting: { type: 'int', default: 32, min: 1, max: 256 },
    /** Ranges in one sequence set. */
    max_sequence_ranges: { type: 'int', default: 10_000, min: 1, max: 100_000 },
    /** Keys in one SEARCH. */
    max_search_keys: { type: 'int', default: 1000, min: 1, max: 10_000 },
    /** Failed logins before the session is closed. */
    max_auth_failures: 'int=3',
    /** Open sessions per account. */
    sessions_per_account: 'int=50',
    /** Open sessions per client address. */
    sessions_per_ip: 'int=20',
    /** A FETCH yields to other sessions after this much work, or after one page of responses. */
    step_budget: { type: 'duration', default: '5ms', min: 1, max: 1000 },
    /** Literals larger than this are streamed instead of buffered; only APPEND takes a streamed literal. */
    stream_threshold: { type: 'bytes', default: '256KB', min: 4096, max: 16 * 1024 * 1024 },
  },
  timeouts: {
    /** A session not authenticated within this is closed. */
    pre_auth: 'duration=60s',
    /** RFC 9051 §5.4: at least 30 minutes. */
    auth_idle: 'duration=30m',
    /**
     * An IDLE command running this long ends with BYE (RFC 2177: clients re-issue IDLE within 29 minutes). A
     * connection with no traffic at all still closes after `auth_idle`.
     */
    idle: { type: 'duration', default: '30m', min: 30 * 60_000, max: 24 * 60 * 60_000 },
  },
  extensions: {
    /** COMPRESS=DEFLATE is on by default (08 §11.6). */
    compress: 'bool=true',
    /** CONDSTORE (RFC 7162). */
    condstore: 'bool=true',
    /** QRESYNC (RFC 7162). */
    qresync: 'bool=true',
    /** SORT (RFC 5256). */
    sort: 'bool=true',
    /** THREAD (RFC 5256). */
    thread: 'bool=true',
    /** ACL (RFC 4314). */
    acl: 'bool=true',
    /** METADATA (RFC 5464). */
    metadata: 'bool=true',
    /** NOTIFY (RFC 5465). */
    notify: 'bool=true',
    /** CATENATE (RFC 4469). */
    catenate: 'bool=true',
    /** Off by default: URLAUTH only serves BURL, which Haraka does not implement; less to attack. */
    urlauth: 'bool=false',
    /** MULTISEARCH (RFC 7377). */
    multisearch: 'bool=true',
    /** UIDONLY (RFC 9586). */
    uidonly: 'bool=false',
    /** UIDBATCHES. */
    uidbatches: 'bool=true',
    /** Capabilities never advertised; `LITERAL+` here offers LITERAL- instead. */
    disabled: 'list=',
  },
} as const satisfies Shape

export type ImapConfig = Infer<typeof imapConfigShape>
