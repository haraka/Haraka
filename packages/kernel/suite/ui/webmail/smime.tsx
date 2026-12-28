import { formatList, type Translator } from 'haraka/i18n'
import type { JSX } from 'preact'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { dateFormatter, formatSize, fullDate } from '../../src/webmail/format.ts'
import type { Email } from '../../src/webmail/jmap/types.ts'
import { inertType } from '../../src/webmail/preview.ts'
import { parseEntity, type Part, quotable, readable } from '../../src/webmail/smime/mime.ts'
import { smime as ns } from '../../src/webmail/smime/smime.i18n.ts'
import { type CertView, isSmimePart, LockedError, SmimeModel, type SmimeState } from '../../src/webmail/state/smime.ts'
import { Store } from '../../src/webmail/state/store.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { askConfirm, Dialog } from './dialogs.tsx'
import { useApp, useStore } from './hooks.ts'
import { useLocale, useT } from './i18n.tsx'
import { saveFile } from '../shared/save-file.ts'
import { Icon } from './icons.tsx'
import type { Inline } from './reader.tsx'

type Translate = Translator<typeof ns.en>['t']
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
  const t = useT(ns)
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
    <Dialog title={t('unlock.title')} onClose={() => finish(false)}>
      <form onSubmit={submit}>
        <p class="muted">{t('unlock.help')}</p>
        <label>
          {t('unlock.passphrase')}
          <input type="password" name="passphrase" autoFocus autocomplete="off" />
        </label>
        {error ? (
          <p class="error" role="alert">
            {error}
          </p>
        ) : null}
        <div class="form-foot">
          <button type="submit" class="primary" disabled={busy}>
            {t('unlock.action')}
          </button>
          <button type="button" onClick={() => finish(false)}>
            {t('unlock.cancel')}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

const STATUS = {
  valid: ['good', 'status.valid'],
  mismatch: ['warn', 'status.mismatch'],
  untrusted: ['warn', 'status.untrusted'],
  expired: ['warn', 'status.expired'],
  invalid: ['bad', 'status.invalid'],
} as const satisfies Readonly<Record<Signature['status'], readonly [tone: string, key: string]>>

/** The verdict on a signature with its signer: `Signed by Name <address>`, else the verdict and the signer after it. */
function verdictText(t: Translate, sig: Signature): string {
  const [, key] = STATUS[sig.status]
  if (sig.signer === null) return t(key)
  const signer = `${sig.signer.name} <${sig.signer.emails.join(', ')}>`
  return sig.status === 'valid' ? t('banner.signedBy', { signer }) : t('banner.verdict', { verdict: t(key), signer })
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
  const t = useT(ns)
  const [details, setDetails] = useState(false)
  if (smime === null || !SmimeModel.isSmime(email)) return null
  if (result === null)
    return (
      <div class="smime-banner" role="status">
        <Icon name="shield" /> {t('banner.checking')}
      </div>
    )
  const sig = result.signatures[0]
  return (
    <div class={`smime-banner ${sig ? STATUS[sig.status][0] : result.error ? 'bad' : 'good'}`} role="status">
      {result.encrypted ? (
        <span class="smime-item">
          <Icon name="lock" /> {!result.locked && result.error ? t('banner.encryptedFailed') : t('banner.encrypted')}
        </span>
      ) : null}
      {sig ? (
        <span class="smime-item">
          <Icon name="shield" /> {verdictText(t, sig)}
          <button type="button" class="link small" aria-expanded={details} onClick={() => setDetails((d) => !d)}>
            {details ? t('banner.hide') : t('banner.details')}
          </button>
        </span>
      ) : null}
      {result.locked ? (
        <button type="button" class="link" onClick={() => void requestUnlock()}>
          {t('banner.unlockToRead')}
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
  const t = useT(ns)
  const s = sig.signer
  // the sender's own certificate, for this sender only: trusting it as an anchor would let it vouch for anyone
  const address = s?.emails.find((e) => from.includes(e))
  const trust = async (): Promise<void> => {
    const cert = sig.certificates[0]
    if (smime === null || cert === undefined || address === undefined) return
    await smime.pin(cert, address)
    model.notify(s ? t('trust.done', { name: s.name, address }) : t('trust.doneUnnamed', { address }))
  }
  return (
    <dl class="details smime-details">
      {sig.reason ? (
        <>
          <dt>{t('details.problem')}</dt>
          <dd>{sig.reason}</dd>
        </>
      ) : null}
      {s ? (
        <>
          <dt>{t('details.certificate')}</dt>
          <dd>{s.name}</dd>
          <dt>{t('details.issuer')}</dt>
          <dd>{s.issuer}</dd>
          <dt>{t('details.valid')}</dt>
          <dd>
            {t('details.validity', {
              from: fullDate(new Date(s.notBefore).toISOString()),
              to: fullDate(new Date(s.notAfter).toISOString()),
            })}
          </dd>
          <dt>SHA-256</dt>
          <dd class="mono">{s.fingerprint}</dd>
        </>
      ) : null}
      {sig.signedAt !== null ? (
        <>
          <dt>{t('details.signedAt')}</dt>
          <dd>{fullDate(new Date(sig.signedAt).toISOString())}</dd>
        </>
      ) : null}
      {sig.status === 'untrusted' && address !== undefined ? (
        <dd>
          <button type="button" onClick={() => void trust().catch((err) => model.notify(errorText(err), true))}>
            {t('details.trust', { address })}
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
  const t = useT(ns)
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
        <ul class="attachments" aria-label={t('attachments.label')}>
          {listed.map((p, i) => (
            <li key={i}>
              <button
                type="button"
                class="attachment"
                onClick={() => saveFile(blobOf(p), p.name ?? t('attachments.unnamed'))}
              >
                <Icon name="attach" /> <span class="att-name">{p.name ?? t('attachments.unnamed')}</span>{' '}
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

/**
 * The message as a reply or forward sees it: without its S/MIME parts, and with the decrypted text when the server
 * only has the envelope. The decrypted message's own attachments are not forwarded: they exist only in the browser.
 */
export function replySource(email: Email, result: Opened | null): Email {
  const attachments = (email.attachments ?? []).filter((a) => !isSmimePart(a.type, a.name))
  if (result?.content === null || result?.content === undefined) return { ...email, attachments }
  const text = quotable(readable(parseEntity(result.content)))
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
  const t = useT(ns)
  const locale = useLocale()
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
      <label class="check" title={canSign ? '' : t('options.noCertificate', { address: from })}>
        <input
          type="checkbox"
          checked={value.sign}
          disabled={!canSign && !value.sign}
          onChange={(e) => onChange({ ...value, sign: e.currentTarget.checked })}
        />{' '}
        {t('options.sign')}
      </label>
      <label class="check">
        <input
          type="checkbox"
          checked={value.encrypt}
          onChange={(e) => onChange({ ...value, encrypt: e.currentTarget.checked })}
        />{' '}
        {t('options.encrypt')}
      </label>
      {value.encrypt && missing.length > 0 ? (
        <span class="muted smime-missing">{t('options.missing', { addresses: formatList(locale, missing) })}</span>
      ) : null}
    </fieldset>
  )
}

/** Settings > S/MIME: your certificates (import a .p12), trusted and collected certificates. */
export function SmimeSettings(): JSX.Element | null {
  const { smime, model } = useApp()
  const t = useT(ns)
  const locale = useLocale()
  const s = useStore(smime?.store ?? OFF, (x) => x)
  const [status, setStatus] = useState('')
  const form = useRef<HTMLFormElement>(null)
  const trustFile = useRef<HTMLInputElement>(null)
  if (smime === null) return null
  const importP12 = async (e: Event): Promise<void> => {
    e.preventDefault()
    const f = new FormData(e.currentTarget as HTMLFormElement)
    const file = f.get('file')
    const password = String(f.get('password') ?? '')
    const passphrase = String(f.get('passphrase') ?? '') || password
    if (!(file instanceof File) || file.size === 0) return setStatus(t('import.chooseFile'))
    setStatus(t('import.working'))
    try {
      const info = await smime.importP12(new Uint8Array(await file.arrayBuffer()), password, passphrase)
      setStatus(t('import.done', { who: info.emails.length > 0 ? formatList(locale, info.emails) : info.name }))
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
      model.notify(t('others.trusted', { count: n }))
    } catch (err) {
      model.notify(errorText(err), true)
    }
  }
  const act = (p: Promise<unknown>) => void p.catch((err) => model.notify(errorText(err), true))
  return (
    <div class="smime-settings">
      <h2>S/MIME</h2>
      <p class="muted">{t('settings.intro')}</p>
      <section class="card" aria-label={t('yours.title')}>
        <h3>{t('yours.title')}</h3>
        {s.identities.length === 0 ? <p class="muted">{t('yours.none')}</p> : null}
        <ul class="cert-list">
          {s.identities.map((c) => (
            <CertRow key={c.fingerprint} cert={c} keepsKey onRemove={() => act(smime.removeIdentity(c.fingerprint))} />
          ))}
        </ul>
        {s.identities.length > 0 ? (
          <div class="form-foot">
            {s.unlocked ? (
              <button type="button" onClick={() => smime.lock()}>
                {t('yours.lock')}
              </button>
            ) : (
              <button type="button" onClick={() => void requestUnlock()}>
                {t('unlock.action')}
              </button>
            )}
          </div>
        ) : null}
        <form ref={form} onSubmit={importP12} aria-label={t('import.label')}>
          <h4>{t('import.title')}</h4>
          <label>
            {t('import.file')}
            <input type="file" name="file" accept=".p12,.pfx,application/x-pkcs12" />
          </label>
          <label>
            {t('import.filePassword')}
            <input type="password" name="password" autocomplete="off" />
          </label>
          <label>
            {t('import.passphrase')}
            <input
              type="password"
              name="passphrase"
              autocomplete="new-password"
              placeholder={t('import.passphraseHint')}
            />
          </label>
          <div class="form-foot">
            <button type="submit" class="primary">
              {t('import.action')}
            </button>
            <span class="muted" aria-live="polite">
              {status}
            </span>
          </div>
        </form>
      </section>
      <section class="card" aria-label={t('others.label')}>
        <h3>{t('others.title')}</h3>
        <p class="muted">{t('others.help')}</p>
        <ul class="cert-list">
          {s.certs.map((c) => (
            <CertRow key={c.fingerprint} cert={c} onRemove={() => act(smime.removeCert(c.fingerprint))} />
          ))}
        </ul>
        <button type="button" onClick={() => trustFile.current?.click()}>
          {t('others.trust')}
        </button>
        <input
          ref={trustFile}
          type="file"
          hidden
          aria-label={t('others.trustFile')}
          accept=".pem,.cer,.crt,.der"
          onChange={(e) => void trust(e.currentTarget.files)}
        />
      </section>
    </div>
  )
}

/** `keepsKey`: removing it deletes a private key, which may be the only copy. */
function CertRow({
  cert,
  keepsKey = false,
  onRemove,
}: {
  cert: CertView
  keepsKey?: boolean
  onRemove: () => void
}): JSX.Element {
  const t = useT(ns)
  const expired = cert.notAfter < Date.now()
  const who = cert.emails.join(', ') || cert.name
  const remove = async (): Promise<void> => {
    if (
      !keepsKey ||
      (await askConfirm({
        title: t('cert.removeKey.title', { name: who }),
        message: t('cert.removeKey.message'),
        confirm: t('cert.remove'),
        danger: true,
      }))
    )
      onRemove()
  }
  return (
    <li class="cert-row">
      <span>
        <strong>{who}</strong>
        {cert.kind === 'trusted' ? <span class="chip">{t('cert.trusted')}</span> : null}
        {cert.kind === 'pinned' ? (
          <span class="chip">{t('cert.trustedFor', { address: cert.address ?? '' })}</span>
        ) : null}
        <span class="muted">
          {' '}
          {t(expired ? 'cert.expired' : 'cert.until', {
            name: cert.name,
            issuer: cert.issuer,
            date: dateFormatter({ year: 'numeric', month: 'numeric', day: 'numeric' }).format(cert.notAfter),
          })}
        </span>
      </span>
      <button type="button" class="link danger" aria-label={t('cert.removeLabel', { name: who })} onClick={remove}>
        {t('cert.remove')}
      </button>
    </li>
  )
}
