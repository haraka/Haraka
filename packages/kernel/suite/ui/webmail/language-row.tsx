import type { JSX } from 'preact'
import type { Locale } from 'haraka/i18n'
import { errorText } from '../../src/webmail/state/mail.ts'
import { core } from './core.i18n.ts'
import { useApp, useStore } from './hooks.ts'
import { appLocale, useT } from './i18n.tsx'

/** The language row of Settings: the account's choice, which every device follows; the device remembers it at once. */
export function LanguageRow(): JSX.Element {
  const { images, model } = useApp()
  const t = useT(core)
  const language = useStore(images.store, (s) => s.settings.language)
  const choose = async (value: '' | Locale): Promise<void> => {
    await appLocale.setAccount(value)
    if (!images.supported) return
    await images.save({ language: value }).catch((err) => model.notify(errorText(err), true))
  }
  return (
    <div>
      <label>
        {t('language.label')}
        <select
          name="language"
          value={language}
          onChange={(e) => void choose((e.currentTarget as HTMLSelectElement).value as '' | Locale)}
        >
          <option value="">{t('language.automatic')}</option>
          <option value="en">{t('language.english')}</option>
          <option value="fr-CA">{t('language.french')}</option>
        </select>
      </label>
      <p class="muted">{t('language.help')}</p>
    </div>
  )
}
