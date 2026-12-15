import type { Infer, Shape } from '@haraka/config/schema'

/** `managesieve.ini`. `[listener:managesieve]` (host, port, tls, proxy_trusted) is read by the server. */
export const managesieveConfigShape = {
  main: {
    /** The IMPLEMENTATION capability. */
    implementation: 'string=Haraka',
    /** Octets of one command line, literals not counted. */
    max_line: 'bytes=8KB',
    /** Failed AUTHENTICATE commands before BYE. */
    max_auth_failures: 'int=3',
    /** Unknown or malformed commands before BYE. */
    max_bad_commands: 'int=10',
    /** A session not authenticated within this is closed; commands do not extend it. */
    pre_auth: 'duration=60s',
    /** RFC 5804 §1.2: at least 30 minutes once authenticated. */
    auth_idle: 'duration=30m',
    /** Unanswered pipelined commands before the server stops reading. */
    max_pipelined: 'int=64',
    /** The MAXREDIRECTS capability; keep it equal to the delivery runner's limit. */
    max_redirects: 'int=4',
    /** The SIEVE capability; empty = every extension @haraka/sieve implements. */
    extensions: 'list=',
  },
  /** Used only when this service creates the script store (no other service provides `sieveScriptStoreRef`). */
  scripts: {
    /** Largest script. */
    max_size: 'bytes=256KB',
    /** Scripts per account. */
    max_scripts: 'int=64',
    /** Longest script name, in octets. */
    max_name: 'int=512',
  },
} as const satisfies Shape

export type ManagesieveConfig = Infer<typeof managesieveConfigShape>
