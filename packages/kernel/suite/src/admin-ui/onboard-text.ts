import type { Values } from 'haraka/i18n'

/** A date inside a message: the UI writes it in the person's language, the English `message` keeps the ISO text. */
export interface OnboardDate {
  readonly date: string
}

/** What a placeholder takes: a value, a date, or a whole message of its own (a record's purpose inside a check). */
export type OnboardParam = string | number | OnboardDate | OnboardText

/** A sentence of the admin namespace `admin-onboard` as the server sends it: the message key and its values. */
export interface OnboardText {
  readonly code: string
  readonly params: Readonly<Record<string, OnboardParam>>
}

export type OnboardTranslate = (key: never, values?: never) => string

const isText = (v: OnboardParam): v is OnboardText => typeof v === 'object' && 'code' in v

/** The sentence of `item` through `t`, with nested messages and dates rendered the same way. */
export function renderOnboard(item: OnboardText, t: OnboardTranslate, date: (iso: string) => string): string {
  const values: Record<string, string | number> = {}
  for (const [name, v] of Object.entries(item.params))
    values[name] =
      typeof v === 'string' || typeof v === 'number' ? v : isText(v) ? renderOnboard(v, t, date) : date(v.date)
  return (t as unknown as (key: string, values: Values) => string)(item.code, values)
}
