/** The accounts of this audit's suite. Every test owns one, so tests may run in parallel. */
export const PASSWORD = 'audit-password-1'
export const DOMAIN = 'suite.test'

const numbered = (prefix: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${prefix}${String(i + 1).padStart(2, '0')}`)

/** Masked-address tests. */
export const MASK_USERS = numbered('m', 24)
/** S/MIME tests that import their own certificate. */
export const SMIME_USERS = numbered('s', 40)
/** Readers whose certificate the fixture messages are encrypted to. */
export const READERS = ['rdr']
/** An address of the person's own that has no certificate. */
export const aliasOf = (user: string): string => `alias-${user}@${DOMAIN}`

export const addressOf = (user: string): string => `${user}@${DOMAIN}`
export const ALL_USERS = [...MASK_USERS, ...SMIME_USERS, ...READERS]
