import { type Infer, type Shape, schema } from '@haraka/config/schema'

/** `ban.ini`. Durations are milliseconds once validated. */
export const banConfigShape = {
  main: {
    /** Count authentication failures and ban. */
    enabled: 'bool=true',
    /** Failures from one IP (IPv6: one /64) counted over this window. */
    ip_window: 'duration=10m',
    /** Failures from one IP within `ip_window` that ban it. */
    ip_threshold: { type: 'int', default: 10, min: 1 },
    /** The first ban; each repeat offence within `repeat_window` doubles it, up to `max_ban`. */
    ban_duration: 'duration=15m',
    /** The longest ban. */
    max_ban: 'duration=24h',
    /** A ban within this of the last one is a repeat offence. */
    repeat_window: 'duration=24h',
    /** Failures for one account counted over this window. */
    account_window: 'duration=1h',
    /**
     * Failures for one account from one source (IPv4 /24, IPv6 /56) within `account_window` that lock the account for
     * that source. Other sources still sign in.
     */
    account_threshold: { type: 'int', default: 30, min: 1 },
    /**
     * How long a locked account refuses logins from the locked source. A refused login is answered as a wrong password,
     * even with the right one, so a lock does not tell a real account from a made-up name.
     */
    account_lock: 'duration=15m',
    /**
     * Failures for one account from every source within `account_window` past which each login to it waits first,
     * from 100ms doubling per further failure up to `account_max_delay`. A correct password still signs in.
     */
    account_delay_threshold: { type: 'int', default: 100, min: 1 },
    /** The longest wait before a login to an account past `account_delay_threshold`. */
    account_max_delay: 'duration=5s',
    /**
     * Automatic IP bans per minute, over every process sharing the store. Past it a new one is refused with an error and
     * the address gets `ip_threshold` login attempts a minute instead, shared by all its connections; bans in force
     * stay, and account locks and failure counts go on: the store never drops a ban to make room, so their number must
     * be bounded.
     */
    auto_ban_rate: { type: 'int', default: 30, min: 1 },
    /** Never banned. */
    allowlist: 'list<cidr>=127.0.0.0/8,::1',
    /** Namespaces the keys when several deployments share one Redis. */
    key_prefix: 'string=ban:',
  },
} as const satisfies Shape

export type BanConfig = Infer<typeof banConfigShape>

export const banConfigSchema = schema(banConfigShape)

export const banConfigDefaults: BanConfig = (banConfigSchema['~standard'].validate({}) as { value: BanConfig }).value
