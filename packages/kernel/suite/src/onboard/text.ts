import type { PlaceholdersOf } from 'haraka/i18n'
import { onboard } from '#admin-ui/onboard.i18n'
import { type OnboardParam, type OnboardText, renderOnboard } from '#admin-ui/onboard-text'

type English = typeof onboard.en

type Params<K extends keyof English> = [PlaceholdersOf<English[K]>] extends [never]
  ? []
  : [params: { readonly [N in PlaceholdersOf<English[K]>]: OnboardParam }]

/** A sentence for the admin UI: the message key (`code`) with its values. */
export const say = <K extends keyof English & string>(code: K, ...params: Params<K>): OnboardText => ({
  code,
  params: params[0] ?? {},
})

/** The English sentence of `text` for API clients and logs; a date stays as the ISO text. */
export const english = (text: OnboardText): string => renderOnboard(text, onboard.in('en').t, (iso) => iso)
