/** The share of the storage limit at which the meter warns, and at which it turns critical. */
export const WARN_AT = 0.8
export const CRITICAL_AT = 0.95

export type MeterLevel = 'ok' | 'warn' | 'critical'

interface Usage {
  readonly used: number
  readonly limit: number
}

/** The part of the limit that is used, 0 to 1. A limit of nothing is all used. */
export const meterShare = ({ used, limit }: Usage): number => (limit > 0 ? Math.min(1, used / limit) : 1)

export function meterLevel(quota: Usage): MeterLevel {
  const share = meterShare(quota)
  return share >= CRITICAL_AT ? 'critical' : share >= WARN_AT ? 'warn' : 'ok'
}
