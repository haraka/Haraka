import type { MethodSpec } from '../dispatch.ts'
import { invalidProperties } from '../errors.ts'
import { singletonMethods } from '../objects.ts'
import { CAP } from '../protocol.ts'
import type { AccountResolver } from '../standard.ts'

export const VACATION_PROPERTIES = ['id', 'isEnabled', 'fromDate', 'toDate', 'subject', 'textBody', 'htmlBody']

/**
 * RFC 8621 §8. The object lives in account metadata at `/private/vendor/haraka/jmap/vacationresponse/singleton`;
 * the delivery step (Sieve vacation, s-sieve) reads it from there to send the replies.
 */
export const VACATION_DEFAULT = {
  id: 'singleton' as const,
  isEnabled: false,
  fromDate: null,
  toDate: null,
  subject: null,
  textBody: null,
  htmlBody: null,
}

function validate(patched: Readonly<Record<string, unknown>>): Record<string, unknown> {
  // RFC 8620 §5.3: a null in a patch removes the property, which for this object means its null default
  const o: Record<string, unknown> = { ...VACATION_DEFAULT, ...patched }
  const bad: string[] = []
  if (typeof o.isEnabled !== 'boolean') bad.push('isEnabled')
  for (const p of ['fromDate', 'toDate'])
    if (o[p] !== null && (typeof o[p] !== 'string' || Number.isNaN(Date.parse(o[p] as string)))) bad.push(p)
  for (const p of ['subject', 'textBody', 'htmlBody']) if (o[p] !== null && typeof o[p] !== 'string') bad.push(p)
  for (const p of Object.keys(o)) if (!VACATION_PROPERTIES.includes(p)) bad.push(p)
  if (bad.length) throw invalidProperties(bad)
  const { id: _id, ...rest } = o
  return rest
}

export function vacationMethods(resolve: AccountResolver): [string, MethodSpec][] {
  return singletonMethods('VacationResponse', CAP.vacation, resolve, VACATION_DEFAULT, validate)
}
