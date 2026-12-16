import type { BlocklistRow, BlocklistStatus } from './onboard.ts'

/** Listed pairs that are not muted: the banner's lines, red. */
export const blocklistAlerts = (s: BlocklistStatus): BlocklistRow[] =>
  s.results.filter((r) => r.status === 'listed' && r.mutedUntil === null)

export interface AddressBlocklists {
  readonly address: string
  /** The pairs to show: listed, muted, or not answered; each with its row. */
  readonly rows: readonly BlocklistRow[]
  /** Lists that answered "not listed". */
  readonly clean: number
  /** No check of this address has run yet. */
  readonly unchecked: boolean
}

/** Each checked address with what needs a look first, then how many lists have it clean. */
export function blocklistsByAddress(s: BlocklistStatus): AddressBlocklists[] {
  return s.addresses.map((address) => {
    const mine = s.results.filter((r) => r.address === address)
    const rank = (r: BlocklistRow) => (r.status === 'listed' ? (r.mutedUntil === null ? 0 : 1) : 2)
    return {
      address,
      rows: mine.filter((r) => r.status !== 'clean').sort((a, b) => rank(a) - rank(b)),
      clean: mine.filter((r) => r.status === 'clean').length,
      unchecked: mine.length === 0,
    }
  })
}

/** What one answer means: `127.0.0.2 (SBL: …)`, or the code alone. */
export const answerText = (r: BlocklistRow): string =>
  r.answers.map((a, i) => (r.meanings[i] ? `${a} (${r.meanings[i]})` : a)).join(', ')

/** Spamhaus answers public resolvers and heavy users with a refusal, not a listing. */
export const usesSpamhausWithoutKey = (s: BlocklistStatus): boolean =>
  !s.dqs && s.lists.some((l) => l.zone === 'zen.spamhaus.org')

export const SKIP_REASON: Readonly<Record<string, string>> = {
  range: 'a range: only single addresses are checked',
  'not an address': 'not an address',
  'not public': 'not a public address',
}
