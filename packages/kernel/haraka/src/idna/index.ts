/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import { decodeALabel } from './display.ts'
import { bidiProblem, codePoint, uLabelProblem } from './protocol.ts'

export { addressKey, displayAddress, displayDomain } from './display.ts'

export type DomainResult =
  | { readonly ok: true; readonly domain: string }
  | { readonly ok: false; readonly reason: string }

const MAX_LABEL = 63
const MAX_NAME = 253
const ACE_PREFIX = 'xn--'
const LDH_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
/**
 * What a domain may contain before mapping; the mapping turns `。` and the like into dots and folds case and width.
 * Besides letters, marks and digits: the joiners and the code points whose RFC 5892 rule is contextual.
 */
const INPUT_CHARACTER = /^(?:[\p{L}\p{M}\p{N}.\-\u3002\uff0e\uff61\u00b7\u0375\u05f3\u05f4\u30fb]|\u200c|\u200d)$/u

/**
 * The WHATWG host parser is UTS 46 ToASCII, the same as `node:url` `domainToASCII`, and runs in browsers too. Only
 * letters, digits, hyphens and dots reach it, so it cannot cut the name short or decode percent escapes.
 */
function toASCII(name: string): string | null {
  try {
    return new URL(`http://${name}`).hostname
  } catch {
    return null
  }
}

const refuse = (reason: string): DomainResult => ({ ok: false, reason })

function labelProblem(l: string): string | null {
  if (l === '') return 'a label is empty'
  const octets = new TextEncoder().encode(l).length
  if (octets > MAX_LABEL) return `label ${l} is ${octets} octets; the limit is ${MAX_LABEL}`
  if (!LDH_LABEL.test(l)) return `label ${l} must be letters, digits and hyphens, and not start or end with a hyphen`
  if (!l.startsWith(ACE_PREFIX)) {
    return l[2] === '-' && l[3] === '-'
      ? `label ${l} has hyphens in its third and fourth positions (RFC 5890 §2.3.1)`
      : null
  }
  const decoded = decodeALabel(l)
  if (decoded === null) return `label ${l} is not a valid internationalized label`
  const problem = uLabelProblem(decoded)
  if (problem) return `label ${l} is not a valid internationalized label: it ${problem}`
  return null
}

/**
 * The stored form of a domain name: the lower-case A-label (UTS 46 mapping, RFC 5890 §2.3.2.1 length and LDH checks,
 * then the IDNA2008 label rules of RFC 5891 §4.2 and RFC 5893 on every `xn--` label). Takes either form, any case, NFC
 * or NFD; a trailing dot is dropped. A refusal carries a reason fit to show.
 */
export function parseDomain(input: string): DomainResult {
  const typed = input.normalize('NFC').trim().replace(/\.$/, '')
  if (typed === '') return refuse('the name is empty')
  for (const c of typed) {
    if (!INPUT_CHARACTER.test(c))
      return refuse(`character ${JSON.stringify(c)} (${codePoint(c)}) is not allowed in a domain name`)
  }
  const domain = toASCII(typed)
  if (domain === null) return refuse('not a valid internationalized domain name')
  const labels = domain.split('.')
  for (const l of labels) {
    const problem = labelProblem(l)
    if (problem) return refuse(problem)
  }
  const decoded = labels.map((l) => decodeALabel(l) ?? l)
  const bidi = bidiProblem(decoded)
  if (bidi) return refuse(`label ${labels[bidi.index]} ${bidi.problem} (RFC 5893)`)
  for (const [i, l] of labels.entries()) {
    if (l.startsWith(ACE_PREFIX) && toASCII(decoded[i] as string) !== l)
      return refuse(`label ${l} is not the A-label of the name it decodes to`)
  }
  if (domain.length > MAX_NAME) return refuse(`the name is ${domain.length} octets; the limit is ${MAX_NAME}`)
  if (!domain.includes('.')) return refuse('a domain name needs at least two labels')
  if (/^\d+$/.test(domain.slice(domain.lastIndexOf('.') + 1))) return refuse('the last label must not be all digits')
  return { ok: true, domain }
}

/** The A-label of `input`, or null when `parseDomain` refuses it. */
export const canonicalDomain = (input: string): string | null => {
  const result = parseDomain(input)
  return result.ok ? result.domain : null
}

/** `address` cut at its last `@`; null without a local part. */
const split = (address: string): { local: string; domain: string } | null => {
  const at = address.lastIndexOf('@')
  return at < 1 ? null : { local: address.slice(0, at), domain: address.slice(at + 1) }
}

/**
 * `address` with its domain as the A-label and the local part as typed; `address` itself when it has no valid domain
 * (an IP literal, no `@`). For the wire and for queues, where the local part keeps its case and its UTF-8.
 */
export function addressWithALabel(address: string): string {
  const parts = split(address)
  const domain = parts && canonicalDomain(parts.domain)
  return parts && domain ? `${parts.local}@${domain}` : address
}

/**
 * The directory key of an address: local part lower-cased and NFC, domain the A-label. Null for text that is not
 * `local@domain` with a valid domain.
 */
export function canonicalAddress(address: string): string | null {
  const parts = split(address.trim())
  const domain = parts && canonicalDomain(parts.domain)
  return parts && domain ? `${parts.local.normalize('NFC').toLowerCase()}@${domain}` : null
}
