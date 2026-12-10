import type { Clock } from '@haraka/core'

export const systemClock: Clock = { now: () => Date.now(), monotonic: () => performance.now() }
