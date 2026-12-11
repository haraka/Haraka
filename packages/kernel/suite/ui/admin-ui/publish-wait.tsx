import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { DoctorReport, HostCertificate, PlannedChange } from '../../src/admin-ui/onboard.ts'
import { cacheNote, elapsed, pollDelay, WAIT_MS, waitDone, waitRows } from '../../src/admin-ui/publish-wait.ts'
import { useApp } from './hooks.ts'
import { Badge, Table } from './widgets.tsx'

const STATE = {
  publishing: { label: 'Publishing…', badge: 'muted' },
  published: { label: 'Published', badge: 'pending' },
  visible: { label: 'Visible', badge: 'ok' },
} as const

const CERT = {
  waiting: { label: 'Waiting for DNS', badge: 'muted' },
  ordering: { label: 'Ordering…', badge: 'pending' },
  issued: { label: 'Issued', badge: 'ok' },
  failed: { label: 'Failed', badge: 'error' },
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
        const [next, certs] = await Promise.all([
          session.onboard.doctor(domain),
          session.onboard.hostCertificates(domain),
        ])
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
      <h2 id="wait-title">Publishing DNS records</h2>
      <p class="wait-head">
        <span>
          {done ? 'Every record is published and visible.' : `Waiting for ${domain}'s records to be visible in DNS.`}
        </span>
        <span class="muted tnum" data-elapsed>
          {elapsed(now - started)}
        </span>
      </p>
      <Table label="Published records">
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} data-record={r.id} data-state={r.state}>
              <th scope="row">{r.label}</th>
              <td>
                <Badge kind={STATE[r.state].badge}>{STATE[r.state].label}</Badge>
              </td>
            </tr>
          ))}
          {(certificates ?? []).map((c) => (
            <tr key={c.name} data-certificate={c.name} data-state={c.status}>
              <th scope="row">
                Certificate <span class="mono">{c.name}</span>
              </th>
              <td>
                <Badge kind={CERT[c.status].badge}>{CERT[c.status].label}</Badge>
                {c.error ? <div class="muted small-text break">{c.error}</div> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
      {late ? (
        <div role="alert" class="wait-late">
          <p>
            {unseen.length
              ? `Not visible yet: ${unseen.map((r) => r.label).join(', ')}.`
              : 'The certificate is still being ordered.'}{' '}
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
              Keep waiting 5 more minutes
            </button>
            <button type="button" onClick={close}>
              Close
            </button>
          </p>
        </div>
      ) : (
        <p class="buttons">
          <button type="button" class={done ? 'primary' : undefined} onClick={close}>
            {done ? 'Done' : 'Close'}
          </button>
        </p>
      )}
    </dialog>
  )
}
