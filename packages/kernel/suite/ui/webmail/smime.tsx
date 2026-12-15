import type { JSX } from 'preact'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { formatSize, fullDate } from '../../src/webmail/format.ts'
import type { Email } from '../../src/webmail/jmap/types.ts'
import { inertType } from '../../src/webmail/preview.ts'
import { parseEntity, type Part, readable } from '../../src/webmail/smime/mime.ts'
import { type CertView, isSmimePart, LockedError, SmimeModel, type SmimeState } from '../../src/webmail/state/smime.ts'
import { Store } from '../../src/webmail/state/store.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { Dialog } from './dialogs.tsx'
import { useApp, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'
import type { Inline } from './reader.tsx'

type Opened = NonNullable<ReturnType<SmimeModel['opened']>>
type Signature = Opened['signatures'][number]

/** Opens the passphrase dialog; set by `UnlockHost` while it is mounted. */
let ask: ((done: (ok: boolean) => void) => void) | null = null

/** Asks for the passphrase and unlocks; false when the user cancels. */
export function requestUnlock(): Promise<boolean> {
  return new Promise((resolve) => {
    if (ask === null) resolve(false)
    else ask(resolve)
  })
}

/** Seals with the user's key, asking for the passphrase first when it is locked. */
export async function sealWithUnlock(smime: SmimeModel, ...args: Parameters<SmimeModel['seal']>): Promise<Uint8Array> {
  try {
    return await smime.seal(...args)
  } catch (err) {
    if (!(err instanceof LockedError) || !(await requestUnlock())) throw err
    return smime.seal(...args)
  }
}

/** The passphrase dialog, shown on request. */
export function UnlockHost({ smime }: { smime: SmimeModel }): JSX.Element | null {
  const [pending, setPending] = useState<((ok: boolean) => void) | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    ask = (done) => {
      setError('')
      setPending(() => done)
    }
    return () => {
      ask = null
    }
  }, [])
  if (pending === null) return null
  const finish = (ok: boolean): void => {
    setPending(null)
    pending(ok)
  }
  const submit = async (e: Event): Promise<void> => {
    e.preventDefault()
    const pass = String(new FormData(e.currentTarget as HTMLFormElement).get('passphrase') ?? '')
    setBusy(true)
    try {
      await smime.unlock(pass)
      finish(true)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title="Unlock your S/MIME key" onClose={() => finish(false)}>
      <form onSubmit={submit}>
        <p class="muted">Your private key is stored in this browser, locked with your passphrase.</p>
        <label>
          Passphrase
          <input type="password" name="passphrase" autoFocus autocomplete="off" />
        </label>
        {error ? (
          <p class="error" role="alert">
            {error}
          </p>
        ) : null}
        <div class="form-foot">
          <button type="submit" class="primary" disabled={busy}>
            Unlock
          </button>
          <button type="button" onClick={() => finish(false)}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  )
}

const STATUS: Readonly<Record<Signature['status'], [tone: string, text: string]>> = {
  valid: ['good', 'Signed'],
  mismatch: ['warn', 'Signed by someone else'],
  untrusted: ['warn', 'Signed with an untrusted certificate'],
  expired: ['warn', 'Signed with an expired certificate'],
  invalid: ['bad', 'Bad signature'],
}

/** The S/MIME result of a message, opened on first show; null while opening, when not S/MIME, or S/MIME is off. */
export function useSmime(email: Email): Opened | null {
  const { smime, model } = useApp()
  const version = useStore(smime?.store ?? OFF, (s) => s.version)
  const [failed, setFailed] = useState<{ email: Email; error: string } | null>(null)
  const isSmime = smime !== null && SmimeModel.isSmime(email)
  useEffect(() => {
    if (isSmime) smime.open(email, model.client).catch((err) => setFailed({ email, error: errorText(err) }))
  }, [email, isSmime, smime, model, version])
  if (!isSmime) return null
  if (failed?.email === email)
    return { signatures: [], encrypted: false, locked: false, error: failed.error, content: null }
  return smime.opened(email) ?? null
}

/** The store `useStore` watches when S/MIME is off: hooks cannot be called conditionally. */
const OFF = new Store<SmimeState>({ loaded: false, identities: [], unlocked: false, certs: [], version: 0 })

/** What S/MIME says about the message: signer and verdict, encryption, a locked key, a failure. */
export function SmimeBanner({ email, result }: { email: Email; result: Opened | null }): JSX.Element | null {
  const { smime } = useApp()
  const [details, setDetails] = useState(false)
  if (smime === null || !SmimeModel.isSmime(email)) return null
  if (result === null)
    return (
      <div class="smime-banner" role="status">
        <Icon name="shield" /> Checking S/MIME…
      </div>
    )
  const sig = result.signatures[0]
  return (
    <div class={`smime-banner ${sig ? STATUS[sig.status][0] : result.error ? 'bad' : 'good'}`} role="status">
      {result.encrypted ? (
        <span class="smime-item">
          <Icon name="lock" /> {result.locked ? 'Encrypted' : result.error ? 'Encrypted, not decrypted' : 'Encrypted'}
        </span>
      ) : null}
      {sig ? (
        <span class="smime-item">
          <Icon name="shield" />{' '}
          {STATUS[sig.status][0] === 'good' ? `${STATUS[sig.status][1]} by` : STATUS[sig.status][1]}
          {sig.signer ? ` ${sig.signer.name} <${sig.signer.emails.join(', ')}>` : ''}
          <button type="button" class="link small" aria-expanded={details} onClick={() => setDetails((d) => !d)}>
            {details ? 'Hide' : 'Details'}
          </button>
        </span>
      ) : null}
      {result.locked ? (
        <button type="button" class="link" onClick={() => void requestUnlock()}>
          Unlock to read
        </button>
      ) : null}
      {result.error ? <span class="smime-error">{result.error}</span> : null}
      {details && sig ? (
        <SignatureDetails sig={sig} from={(email.from ?? []).map((a) => a.email.toLowerCase())} />
      ) : null}
    </div>
  )
}

function SignatureDetails({ sig, from }: { sig: Signature; from: readonly string[] }): JSX.Element {
  const { smime, model } = useApp()
  const s = sig.signer
  // the sender's own certificate, for this sender only: trusting it as an anchor would let it vouch for anyone
  const address = s?.emails.find((e) => from.includes(e))
  const trust = async (): Promise<void> => {
    const cert = sig.certificates[0]
    if (smime === null || cert === undefined || address === undefined) return
    await smime.pin(cert, address)
    model.notify(`You now trust ${s?.name ?? 'this certificate'} for mail from ${address}`)
  }
  return (
    <dl class="details smime-details">
      {sig.reason ? (
        <>
          <dt>Problem</dt>
          <dd>{sig.reason}</dd>
        </>
      ) : null}
      {s ? (
        <>
          <dt>Certificate</dt>
          <dd>{s.name}</dd>
          <dt>Issued by</dt>
          <dd>{s.issuer}</dd>
          <dt>Valid</dt>
          <dd>
            {fullDate(new Date(s.notBefore).toISOString())} – {fullDate(new Date(s.notAfter).toISOString())}
          </dd>
          <dt>SHA-256</dt>
          <dd class="mono">{s.fingerprint}</dd>
        </>
      ) : null}
      {sig.signedAt !== null ? (
        <>
          <dt>Signed (by its own clock)</dt>
          <dd>{fullDate(new Date(sig.signedAt).toISOString())}</dd>
        </>
      ) : null}
      {sig.status === 'untrusted' && address !== undefined ? (
        <dd>
          <button type="button" onClick={() => void trust().catch((err) => model.notify(errorText(err), true))}>
            Trust this certificate for {address}
          </button>
        </dd>
      ) : null}
    </dl>
  )
}

/** A decrypted (or opaque-signed) message's own content: its body and its attachments. */
export function DecryptedBody({
  content,
  html,
  text,
}: {
  content: Uint8Array
  html: (html: string, inline: Inline) => JSX.Element
  text: (text: string) => JSX.Element
}): JSX.Element {
  const shown = useMemo(() => readable(parseEntity(content)), [content])
  const inline = useMemo<Inline>(
    () => async (wanted) =>
      shown.attachments.flatMap((p) => (p.cid !== null && wanted.includes(p.cid) ? [[p.cid, blobOf(p)] as const] : [])),
    [shown],
  )
  const listed = shown.attachments.filter((p) => p.cid === null || p.disposition === 'attachment')
  return (
    <>
      {shown.html !== null ? html(shown.html, inline) : text(shown.text)}
      {listed.length > 0 ? (
        <ul class="attachments" aria-label="Attachments">
          {listed.map((p, i) => (
            <li key={i}>
              <button type="button" class="attachment" onClick={() => save(p)}>
                <Icon name="attach" /> <span class="att-name">{p.name ?? 'attachment'}</span>{' '}
                <span class="muted">{formatSize(p.body.length)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  )
}

// the sender chose the type: as for downloads, nothing it names may open as a page of the webmail
const blobOf = (p: Part): Blob => new Blob([p.body as Uint8Array<ArrayBuffer>], { type: inertType(p.type) })

function save(p: Part): void {
  const url = URL.createObjectURL(blobOf(p))
  const a = document.createElement('a')
  a.href = url
  a.download = p.name ?? 'attachment'
  a.rel = 'noopener'
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/**
 * The message as a reply or forward sees it: without its S/MIME parts, and with the decrypted text when the server
 * only has the envelope. The decrypted message's own attachments are not forwarded: they exist only in the browser.
 */
export function replySource(email: Email, result: Opened | null): Email {
  const attachments = (email.attachments ?? []).filter((a) => !isSmimePart(a.type, a.name))
  if (result?.content === null || result?.content === undefined) return { ...email, attachments }
  const text = readable(parseEntity(result.content)).text
  return {
    ...email,
    attachments,
    textBody: [{ partId: 'smime', blobId: null, size: text.length, name: null, type: 'text/plain' }],
    htmlBody: [],
    bodyValues: { smime: { value: text } },
  }
}

/** Sign and Encrypt in compose, with what is missing for each. */
export function SmimeOptions({
  value,
  from,
  to,
  onChange,
}: {
  value: { sign: boolean; encrypt: boolean }
  from: string
  to: readonly string[]
  onChange: (v: { sign: boolean; encrypt: boolean }) => void
}): JSX.Element | null {
  const { smime } = useApp()
  const version = useStore(smime?.store ?? OFF, (s) => s.version)
  const identities = useStore(smime?.store ?? OFF, (s) => s.identities)
  const [missing, setMissing] = useState<string[]>([])
  const key = to.join(',')
  useEffect(() => {
    if (smime === null || !value.encrypt || to.length === 0) {
      setMissing([])
      return
    }
    let alive = true
    smime.recipients(to).then(
      (r) => alive && setMissing(r.missing),
      () => {},
    )
    return () => {
      alive = false
    }
  }, [smime, value.encrypt, key, version])
  if (smime === null) return null
  const canSign = identities.some((i) => i.canSign && i.emails.includes(from.toLowerCase()))
  return (
    <fieldset class="smime-options" aria-label="S/MIME">
      <label class="check" title={canSign ? '' : `You have no certificate for ${from}`}>
        <input
          type="checkbox"
          checked={value.sign}
          disabled={!canSign && !value.sign}
          onChange={(e) => onChange({ ...value, sign: e.currentTarget.checked })}
        />{' '}
        Sign
      </label>
      <label class="check">
        <input
          type="checkbox"
          checked={value.encrypt}
          onChange={(e) => onChange({ ...value, encrypt: e.currentTarget.checked })}
        />{' '}
        Encrypt
      </label>
      {value.encrypt && missing.length > 0 ? (
        <span class="muted smime-missing">No certificate for {missing.join(', ')}</span>
      ) : null}
    </fieldset>
  )
}

/** Settings > S/MIME: your certificates (import a .p12), trusted and collected certificates. */
export function SmimeSettings(): JSX.Element {
  const { smime, model } = useApp()
  const s = useStore(smime?.store ?? OFF, (x) => x)
  const [status, setStatus] = useState('')
  const form = useRef<HTMLFormElement>(null)
  const trustFile = useRef<HTMLInputElement>(null)
  if (smime === null) return <p>S/MIME is not enabled on this server.</p>
  const importP12 = async (e: Event): Promise<void> => {
    e.preventDefault()
    const f = new FormData(e.currentTarget as HTMLFormElement)
    const file = f.get('file')
    const password = String(f.get('password') ?? '')
    const passphrase = String(f.get('passphrase') ?? '') || password
    if (!(file instanceof File) || file.size === 0) return setStatus('Choose a .p12 or .pfx file')
    setStatus('Importing…')
    try {
      const info = await smime.importP12(new Uint8Array(await file.arrayBuffer()), password, passphrase)
      setStatus(`Imported the certificate for ${info.emails.join(', ') || info.name}`)
      form.current?.reset()
    } catch (err) {
      setStatus(errorText(err))
    }
  }
  const trust = async (list: FileList | null): Promise<void> => {
    const file = list?.[0]
    if (file === undefined) return
    try {
      const n = await smime.trust(new Uint8Array(await file.arrayBuffer()))
      model.notify(`Trusted ${n} certificate${n === 1 ? '' : 's'}`)
    } catch (err) {
      model.notify(errorText(err), true)
    }
  }
  const act = (p: Promise<unknown>) => void p.catch((err) => model.notify(errorText(err), true))
  return (
    <div class="smime-settings">
      <h2>S/MIME</h2>
      <p class="muted">
        Sign and encrypt mail with your certificate. Your private key stays in this browser, locked with your
        passphrase; it is never sent to the server. Import it on each browser you use.
      </p>
      <section class="card" aria-label="Your certificates">
        <h3>Your certificates</h3>
        {s.identities.length === 0 ? <p class="muted">None yet.</p> : null}
        <ul class="cert-list">
          {s.identities.map((c) => (
            <CertRow key={c.fingerprint} cert={c} onRemove={() => act(smime.removeIdentity(c.fingerprint))} />
          ))}
        </ul>
        {s.identities.length > 0 ? (
          <div class="form-foot">
            {s.unlocked ? (
              <button type="button" onClick={() => smime.lock()}>
                Lock
              </button>
            ) : (
              <button type="button" onClick={() => void requestUnlock()}>
                Unlock
              </button>
            )}
          </div>
        ) : null}
        <form ref={form} onSubmit={importP12} aria-label="Import a certificate">
          <h4>Import a certificate and key (.p12, .pfx)</h4>
          <label>
            File
            <input type="file" name="file" accept=".p12,.pfx,application/x-pkcs12" />
          </label>
          <label>
            File password
            <input type="password" name="password" autocomplete="off" />
          </label>
          <label>
            Passphrase for this browser
            <input type="password" name="passphrase" autocomplete="new-password" placeholder="the file password" />
          </label>
          <div class="form-foot">
            <button type="submit" class="primary">
              Import
            </button>
            <span class="muted" aria-live="polite">
              {status}
            </span>
          </div>
        </form>
      </section>
      <section class="card" aria-label="Other certificates">
        <h3>Other people’s certificates</h3>
        <p class="muted">
          Collected from signed mail you receive, for encrypting to them; and certificates you trust, such as your
          organisation’s own certificate authority.
        </p>
        <ul class="cert-list">
          {s.certs.map((c) => (
            <CertRow key={c.fingerprint} cert={c} onRemove={() => act(smime.removeCert(c.fingerprint))} />
          ))}
        </ul>
        <button type="button" onClick={() => trustFile.current?.click()}>
          Trust a certificate (.pem, .cer, .crt)…
        </button>
        <input
          ref={trustFile}
          type="file"
          hidden
          aria-label="Certificate to trust"
          accept=".pem,.cer,.crt,.der"
          onChange={(e) => void trust(e.currentTarget.files)}
        />
      </section>
    </div>
  )
}

function CertRow({ cert, onRemove }: { cert: CertView; onRemove: () => void }): JSX.Element {
  const expired = cert.notAfter < Date.now()
  return (
    <li class="cert-row">
      <span>
        <strong>{cert.emails.join(', ') || cert.name}</strong>
        {cert.kind === 'trusted' ? <span class="chip">Trusted</span> : null}
        {cert.kind === 'pinned' ? <span class="chip">Trusted for {cert.address}</span> : null}
        <span class="muted">
          {' '}
          {cert.name} · issued by {cert.issuer} · {expired ? 'expired' : 'until'}{' '}
          {new Date(cert.notAfter).toLocaleDateString()}
        </span>
      </span>
      <button type="button" class="link danger" onClick={onRemove}>
        Remove
      </button>
    </li>
  )
}
