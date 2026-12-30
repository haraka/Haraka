import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { DoctorReport, HostCertificate, PlannedChange } from '../../src/admin-ui/onboard.ts'
import { adminPublish } from '../../src/admin-ui/publish.i18n.ts'
import {
  cacheNote,
  elapsed,
  failureReason,
  pollDelay,
  retryNote,
  WAIT_MS,
  waitDone,
  waitRows,
} from '../../src/admin-ui/publish-wait.ts'
import { useApp } from './hooks.ts'
import { Trans, useT } from './i18n.tsx'
import { Badge, Table } from './widgets.tsx'

const STATE = {
  publishing: { label: 'wait.state.publishing', badge: 'muted' },
  published: { label: 'wait.state.published', badge: 'pending' },
  visible: { label: 'wait.state.visible', badge: 'ok' },
} as const

const CERT = {
  waiting: { label: 'wait.cert.waiting', badge: 'muted' },
  ordering: { label: 'wait.cert.ordering', badge: 'pending' },
  issued: { label: 'wait.cert.issued', badge: 'ok' },
  failed: { label: 'wait.cert.failed', badge: 'error' },
} as const

/**
 * After a publish: each written record, published (on the zone's name servers) then visible (through the resolver
 * receivers use too), checked with backoff for five minutes at a time; then the client hosts' certificate.
 */
export function PublishWait({
  domain,
  changes,
  report: first,
  onClose,
}: {
  domain: string
  changes: readonly PlannedChange[]
  report: DoctorReport
  onClose: (report: DoctorReport) => void
}): JSX.Element {
  const t = useT(adminPublish)
  const { session } = useApp()
  const dialog = useRef<HTMLDialogElement>(null)
  const [report, setReport] = useState(first)
  const [certificates, setCertificates] = useState<readonly HostCertificate[] | null>(null)
  const [started] = useState(() => Date.now())
  const [now, setNow] = useState(started)
  const [deadline, setDeadline] = useState(started + WAIT_MS)
  const [attempt, setAttempt] = useState(0)
  const rows = waitRows(changes, report)
  const done = certificates !== null && waitDone(rows, certificates)
  const late = !done && now >= deadline

  useEffect(() => {
    dialog.current?.showModal()
    // the publish's own check may already have ordered the certificate
    session.onboard.hostCertificates(domain).then(
      (c) => setCertificates(c.names),
      () => setCertificates([]),
    )
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [])

  useEffect(() => {
    if (done || late) return
    let live = true
    const timer = setTimeout(async () => {
      try {
        // the check orders the certificates whose names it sees: read them after it
        const next = await session.onboard.doctor(domain)
        const certs = await session.onboard.hostCertificates(domain)
        if (!live) return
        setReport(next)
        setCertificates(certs.names)
      } catch {
        // a failed check is one more attempt; the next comes after the backoff
      }
      if (live) setAttempt((n) => n + 1)
    }, pollDelay(attempt))
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [attempt, done, late])

  const close = () => {
    dialog.current?.close()
    onClose(report)
  }
  const unseen = rows.filter((r) => r.required && r.state !== 'visible')
  return (
    <dialog
      ref={dialog}
      class="wait-dialog"
      aria-labelledby="wait-title"
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
    >
      <h2 id="wait-title">{t('wait.title')}</h2>
      <p class="wait-head">
        <span>{done ? t('wait.done') : t('wait.waiting', { domain })}</span>
        <span class="muted tnum" data-elapsed>
          {elapsed(now - started)}
        </span>
      </p>
      <Table label={t('wait.table')}>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} data-record={r.id} data-state={r.state}>
              <th scope="row">{r.label}</th>
              <td>
                <Badge kind={STATE[r.state].badge}>{t(STATE[r.state].label)}</Badge>
              </td>
            </tr>
          ))}
          {(certificates ?? []).map((c) => (
            <tr key={c.name} data-certificate={c.name} data-state={c.status}>
              <th scope="row">
                <Trans ns={adminPublish} k="wait.cert" slots={{ name: <span class="mono">{c.name}</span> }} />
              </th>
              <td>
                <Badge kind={CERT[c.status].badge}>{t(CERT[c.status].label)}</Badge>
                {c.status === 'failed' ? <div class="small-text">{failureReason(c)}</div> : null}
                {retryNote(c) ? <div class="muted small-text">{retryNote(c)}</div> : null}
                {c.error ? (
                  <details class="small-text">
                    <summary>{t('wait.cert.details')}</summary>
                    <div class="muted break">{c.error}</div>
                  </details>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
      {late ? (
        <div role="alert" class="wait-late">
          <p>
            {unseen.length
              ? t('wait.unseen', { records: unseen.map((r) => r.label).join(', ') })
              : certificates?.some((c) => c.status === 'waiting')
                ? t('wait.certs.waiting')
                : t('wait.ordering')}{' '}
            {unseen.length ? cacheNote(report) : null}
          </p>
          <p class="buttons">
            <button
              type="button"
              class="primary"
              onClick={() => {
                setDeadline(Date.now() + WAIT_MS)
                setAttempt(0)
              }}
            >
              {t('wait.keep')}
            </button>
            <button type="button" onClick={close}>
              {t('wait.close')}
            </button>
          </p>
        </div>
      ) : (
        <p class="buttons">
          <button type="button" class={done ? 'primary' : undefined} onClick={close}>
            {done ? t('wait.finish') : t('wait.close')}
          </button>
        </p>
      )}
    </dialog>
  )
}
