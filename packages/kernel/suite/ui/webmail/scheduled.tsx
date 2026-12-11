import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { addressList, fullDate } from '../../src/webmail/format.ts'
import { errorText, type Scheduled } from '../../src/webmail/state/mail.ts'
import { useApp } from './hooks.ts'

/** Messages the server holds for later (send later), with Cancel. */
export function ScheduledView(): JSX.Element {
  const { model } = useApp()
  const [list, setList] = useState<readonly Scheduled[] | null>(null)
  const load = (): void => {
    model.scheduled().then(setList, (err) => {
      setList([])
      model.notify(errorText(err), true)
    })
  }
  useEffect(load, [model])
  return (
    <section class="settings scheduled" aria-label="Scheduled">
      <div class="settings-body">
        <h2>Scheduled</h2>
        {list === null ? <p class="muted">Loading…</p> : null}
        {list?.length === 0 ? <p class="muted">Nothing is scheduled.</p> : null}
        <ul class="scheduled-list">
          {(list ?? []).map((s) => (
            <li key={s.id} class="card">
              <strong>{s.subject || '(no subject)'}</strong>
              <span class="muted">
                to {addressList(s.to)} · {fullDate(s.sendAt)}
              </span>
              <div class="form-foot">
                <button
                  type="button"
                  onClick={() => {
                    model.cancelScheduled(s).then(load, load)
                  }}
                >
                  Cancel and edit
                </button>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
