import type { Infer, Shape } from '@haraka/config/schema'

/** `pop3.ini`. Listener sections are `[listener:<name>]` in the daemon, as for IMAP. */
export const pop3ConfigShape = {
  main: {
    /** The text of the `+OK` greeting. */
    greeting: 'string=Haraka POP3 ready',
    /** The `IMPLEMENTATION` CAPA line (RFC 2449 §6.9); empty hides it. */
    implementation: 'string=Haraka',
    /** The SASL host name; unset is the OS host name. */
    hostname: 'string?',
    /** USER/PASS and PLAIN/LOGIN only after TLS (RFC 2595 §2.2, 06 M16), as IMAP's LOGINDISABLED. */
    login_requires_tls: 'bool=true',
    /** Offer STLS on the plaintext listener. */
    stls: 'bool=true',
    /** RETR marks the message `\Seen` in the store, as IMAP FETCH BODY[] does. */
    retr_sets_seen: 'bool=true',
    /** One POP3 session per account at a time; a second login gets `-ERR [IN-USE]` (RFC 2449 §8.1.1). */
    exclusive: 'bool=false',
  },
  listener: {
    /** Plaintext listener (STLS), `[address]:port`; empty: off. */
    pop3: 'string=[::]:110',
    /** Implicit TLS listener (RFC 8314); empty: off. */
    pop3s: 'string=[::]:995',
  },
  limits: {
    /** RFC 2449 §4: 255 octets; real clients send longer USER/PASS lines. */
    max_line: 'bytes=1KB',
    /** Longest SASL response line. */
    max_auth_line: 'bytes=16KB',
    /** Unknown or invalid commands before the session is closed. */
    max_bad_commands: 'int=10',
    /** Failed logins before the session is closed. */
    max_auth_failures: 'int=3',
    /** 0 = unlimited. */
    sessions_per_ip: 'int=20',
  },
  timeouts: {
    /** A session not authenticated within this is closed. */
    pre_auth: 'duration=60s',
    /** RFC 1939 §3: the autologout timer is at least 10 minutes; lower values are raised to that. */
    autologout: 'duration=10m',
  },
} as const satisfies Shape

export type Pop3Config = Infer<typeof pop3ConfigShape>

/** RFC 1939 §3. */
export const MIN_AUTOLOGOUT_MS = 600_000
