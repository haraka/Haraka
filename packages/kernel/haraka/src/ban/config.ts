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
    /** Failures for one account within `account_window` that lock it. */
    account_threshold: { type: 'int', default: 30, min: 1 },
    /** How long a locked account refuses logins. */
    account_lock: 'duration=15m',
    /**
     * Automatic bans and account locks per minute, over every process sharing the store. Past it a new one is refused
     * with an error and those in force stay: the store never drops a ban to make room, so their number must be bounded.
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
