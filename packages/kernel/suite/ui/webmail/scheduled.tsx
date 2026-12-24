import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { addressList, fullDate } from '../../src/webmail/format.ts'
import { compose } from '../../src/webmail/compose.i18n.ts'
import { errorText, type Scheduled } from '../../src/webmail/state/mail.ts'
import { useApp } from './hooks.ts'
import { useT } from './i18n.tsx'

/** Messages the server holds for later (send later), with Cancel. */
export function ScheduledView(): JSX.Element {
  const { model } = useApp()
  const t = useT(compose)
  const [list, setList] = useState<readonly Scheduled[] | null>(null)
  const load = (): void => {
    model.scheduled().then(setList, (err) => {
      setList([])
      model.notify(errorText(err), true)
    })
  }
  useEffect(load, [model])
  return (
    <section class="settings scheduled" aria-label={t('scheduled.title')}>
      <div class="settings-body">
        <h2>{t('scheduled.title')}</h2>
        {list === null ? <p class="muted">{t('scheduled.loading')}</p> : null}
        {list?.length === 0 ? <p class="muted">{t('scheduled.empty')}</p> : null}
        <ul class="scheduled-list">
          {(list ?? []).map((s) => (
            <li key={s.id} class="card">
              <strong>{s.subject || t('subject.none')}</strong>
              <span class="muted">{t('scheduled.line', { to: addressList(s.to), when: fullDate(s.sendAt) })}</span>
              <div class="form-foot">
                <button
                  type="button"
                  onClick={() => {
                    model.cancelScheduled(s).then(load, load)
                  }}
                >
                  {t('scheduled.cancel')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
