/**
 * IDNA2008 label checks (RFC 5891 §4.2 and §5.4, RFC 5892, RFC 5893) on decoded U-labels, with no data tables. No
 * `node:` imports, so the web apps bundle it.
 *
 * RFC 5892's derived property table is generated from Unicode data this code does not have. §2 and §3 are evaluated
 * from what the runtime offers (`\p{...}` escapes, `normalize`, `toLowerCase`), so the result follows the Unicode
 * version of the runtime, not of the RFC, and deviates in these ways:
 * - Case folding is `toLowerCase` (Cherokee: `toUpperCase`), not Unicode full case folding.
 * - Joining_Type and Bidi_Class do not exist as escapes. The ZWNJ rule takes every letter of a cursive script as dual
 *   joining except a list of right-joining Arabic and Syriac letters. Bidi classes come from scripts: letters of
 *   right-to-left scripts are R, other letters L, Mn marks NSM, ASCII digits and U+06F0..U+06F9 EN, U+0660..U+0669 AN,
 *   the remaining allowed characters ON or ES.
 * - Hangul Jamo and the ignorable blocks are code point ranges.
 */

const PVALID_EXCEPTION = /^[\u00df\u03c2\u06fd\u06fe\u0f0b\u3007]$/u
const CONTEXTO = /^[\u00b7\u0375\u05f3\u05f4\u30fb\u0660-\u0669\u06f0-\u06f9]$/u
const DISALLOWED_EXCEPTION = /^[\u0640\u07fa\u302e\u302f\u3031-\u3035\u303b]$/u
const LDH = /^[a-z0-9-]$/
const JOIN_CONTROL = /^\p{Join_Control}$/u
const IGNORABLE =
  /^(?:[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Noncharacter_Code_Point}]|[\u20d0-\u20ff]|[\u{1d100}-\u{1d24f}])$/u
const OLD_HANGUL_JAMO = /^[\u1100-\u11ff\ua960-\ua97c\ud7b0-\ud7c6\ud7cb-\ud7fb]$/u
const LETTER_DIGIT = /^(?:[\p{Ll}\p{Lu}\p{Lo}\p{Nd}\p{Lm}]|[\p{Mn}\p{Mc}])$/u
const CHEROKEE = /^\p{Script=Cherokee}$/u

export type DerivedProperty = 'PVALID' | 'CONTEXTJ' | 'CONTEXTO' | 'DISALLOWED'

const nfkc = (s: string) => s.normalize('NFKC')
const fold = (s: string) => (CHEROKEE.test(s) ? s.toUpperCase() : s.toLowerCase())

/** RFC 5892 §3 for one code point. */
export function derivedProperty(c: string): DerivedProperty {
  if (PVALID_EXCEPTION.test(c)) return 'PVALID'
  if (CONTEXTO.test(c)) return 'CONTEXTO'
  if (DISALLOWED_EXCEPTION.test(c)) return 'DISALLOWED'
  if (LDH.test(c)) return 'PVALID'
  if (JOIN_CONTROL.test(c)) return 'CONTEXTJ'
  if (nfkc(fold(nfkc(c))) !== c) return 'DISALLOWED'
  if (IGNORABLE.test(c) || OLD_HANGUL_JAMO.test(c)) return 'DISALLOWED'
  return LETTER_DIGIT.test(c) ? 'PVALID' : 'DISALLOWED'
}

export const codePoint = (c: string) => `U+${(c.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, '0')}`

/**
 * Canonical_Combining_Class 9 without the table: canonical ordering swaps a mark with a following U+3099 (class 8) only
 * above class 8, and a preceding U+05B0 (class 10) with it only below class 10.
 */
const isVirama = (c: string): boolean =>
  `${c}\u3099`.normalize('NFD') === `\u3099${c}` && `\u05b0${c}`.normalize('NFD') === `${c}\u05b0`

const CURSIVE =
  /^[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Mongolian}\p{Script=Nko}\p{Script=Mandaic}\p{Script=Phags_Pa}]$/u
const RIGHT_JOINING =
  /^[\u0622-\u0625\u0627\u0629\u062f-\u0632\u0648\u0671-\u0673\u0675-\u0677\u0688-\u0699\u06c0\u06c3-\u06cb\u06cd\u06cf\u06d2\u06d3\u06d5\u06ee\u06ef\u0710\u0715-\u0719\u071e\u0728\u072a\u072c\u072f]$/u
const GREEK = /^\p{Script=Greek}$/u
const HEBREW = /^\p{Script=Hebrew}$/u
const JAPANESE = /^[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]$/u
const ARABIC_INDIC = /^[\u0660-\u0669]$/u
const EXTENDED_ARABIC_INDIC = /^[\u06f0-\u06f9]$/u
const LETTER = /^\p{L}$/u
const MARK = /^\p{Mn}$/u

const joinsRight = (c: string) => LETTER.test(c) && CURSIVE.test(c) && !RIGHT_JOINING.test(c)
const joinsLeft = (c: string) => LETTER.test(c) && CURSIVE.test(c)

/** The contextual rules of RFC 5892 appendix A for the CONTEXTJ and CONTEXTO code point at `i`. */
function contextAllows(chars: readonly string[], i: number): boolean {
  const c = chars[i] as string
  const before = chars[i - 1]
  const after = chars[i + 1]
  if (c === '\u200d') return before !== undefined && isVirama(before)
  if (c === '\u200c') {
    if (before !== undefined && isVirama(before)) return true
    const left = chars.slice(0, i).findLast((x) => !MARK.test(x))
    const right = chars.slice(i + 1).find((x) => !MARK.test(x))
    return left !== undefined && right !== undefined && joinsRight(left) && joinsLeft(right)
  }
  if (c === '\u00b7') return before === 'l' && after === 'l'
  if (c === '\u0375') return after !== undefined && GREEK.test(after)
  if (c === '\u05f3' || c === '\u05f4') return before !== undefined && HEBREW.test(before)
  if (c === '\u30fb') return chars.some((x) => JAPANESE.test(x))
  if (ARABIC_INDIC.test(c)) return !chars.some((x) => EXTENDED_ARABIC_INDIC.test(x))
  return !chars.some((x) => ARABIC_INDIC.test(x))
}

const COMBINING = /^\p{M}$/u

/**
 * Why `label`, a decoded U-label, is not valid for registration or lookup (RFC 5891 §4.2.2, §4.2.3.1-§4.2.3.3 and
 * §5.4), or null. The Bidi rule needs the whole name: `bidiProblem`.
 */
export function uLabelProblem(label: string): string | null {
  if (label !== label.normalize('NFC')) return 'is not in Normalization Form C'
  const chars = [...label]
  if (chars[2] === '-' && chars[3] === '-') return 'has hyphens in its third and fourth positions'
  if (chars[0] === '-' || chars.at(-1) === '-') return 'starts or ends with a hyphen'
  if (COMBINING.test(chars[0] as string)) return 'starts with a combining mark'
  for (const [i, c] of chars.entries()) {
    const property = derivedProperty(c)
    if (property === 'DISALLOWED') return `contains ${codePoint(c)}, which IDNA2008 does not allow`
    if (property !== 'PVALID' && !contextAllows(chars, i))
      return `contains ${codePoint(c)} in a place where IDNA2008 does not allow it`
  }
  return null
}

type BidiClass = 'L' | 'R' | 'EN' | 'AN' | 'ES' | 'ON' | 'NSM' | 'BN'

const RTL_SCRIPT =
  /^[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}]$/u

function bidiClass(c: string): BidiClass {
  if (c === '-') return 'ES'
  if (/^[0-9\u06f0-\u06f9]$/u.test(c)) return 'EN'
  if (ARABIC_INDIC.test(c)) return 'AN'
  if (c === '\u200c' || c === '\u200d') return 'BN'
  if (c === '\u05f3' || c === '\u05f4') return 'R'
  if (/^[\u00b7\u0375\u30fb]$/u.test(c)) return 'ON'
  if (MARK.test(c)) return 'NSM'
  return RTL_SCRIPT.test(c) ? 'R' : 'L'
}

const RTL_ALLOWED: ReadonlySet<BidiClass> = new Set(['R', 'EN', 'AN', 'ES', 'ON', 'BN', 'NSM'])
const LTR_ALLOWED: ReadonlySet<BidiClass> = new Set(['L', 'EN', 'ES', 'ON', 'BN', 'NSM'])

/** RFC 5893 §2 rules 1-6 for one label of a Bidi domain name. */
function bidiLabelProblem(label: string): string | null {
  const classes = [...label].map(bidiClass)
  const rtl = classes[0] === 'R'
  if (!rtl && classes[0] !== 'L') return 'must start with a letter in a name that has right-to-left labels'
  if (!classes.every((k) => (rtl ? RTL_ALLOWED : LTR_ALLOWED).has(k)))
    return rtl
      ? 'mixes left-to-right characters into a right-to-left label'
      : 'mixes right-to-left characters into a left-to-right label'
  const last = classes.findLast((k) => k !== 'NSM')
  if (!last || !(rtl ? ['R', 'EN', 'AN'] : ['L', 'EN']).includes(last))
    return 'must end with a letter or a digit in a name that has right-to-left labels'
  if (rtl && classes.includes('EN') && classes.includes('AN')) return 'mixes two kinds of digits'
  return null
}

/**
 * RFC 5893: when any label is written right to left, every label must meet the Bidi rule. Takes the decoded labels;
 * gives the index of the first label that does not, with the reason, or null.
 */
export function bidiProblem(labels: readonly string[]): { index: number; problem: string } | null {
  const isRtl = (l: string) => [...l].some((c) => ['R', 'AN'].includes(bidiClass(c)))
  if (!labels.some(isRtl)) return null
  for (const [index, l] of labels.entries()) {
    const problem = bidiLabelProblem(l)
    if (problem) return { index, problem }
  }
  return null
}
