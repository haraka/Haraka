import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { adminLinks } from '../../src/webmail/admin-link.ts'
import { useApp } from './hooks.ts'
import { useT } from './i18n.tsx'
import { settingsText } from './settings.i18n.ts'

/** Password, two-step sign-in, passkeys and app passwords live on the admin UI's account page; without it, name who can help. */
export function AccountHint(): JSX.Element | null {
  const { config } = useApp()
  const t = useT(settingsText)
  const [missing, setMissing] = useState(false)
  useEffect(() => {
    let live = true
    void adminLinks(config.adminUrl).then((links) => live && setMissing(links === null))
    return () => {
      live = false
    }
  }, [config.adminUrl])
  return missing ? <p class="muted account-hint">{t('account.unavailable')}</p> : null
}
