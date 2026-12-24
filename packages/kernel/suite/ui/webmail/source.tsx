import { useEffect, useRef, useState } from 'preact/hooks'
import { SOURCE_LIMIT, sourceText } from '../../src/webmail/source.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { Dialog } from './dialogs.tsx'
import { saveBlob, useApp } from './hooks.ts'
import { Trans, useT } from './i18n.tsx'
import { mail } from './mail.i18n.ts'

interface Source {
  readonly text: string
  /** Set when the text stops at `SOURCE_LIMIT`: the message to download whole. */
  readonly whole?: { readonly blobId: string; readonly name: string }
}

export function useSource() {
  const t = useT(mail)
  const { model } = useApp()
  const [source, setSource] = useState<Source | null>(null)
  const request = useRef(0)
  useEffect(
    () => () => {
      request.current++
    },
    [],
  )

  const showSource = async (blobId: string, name: string): Promise<void> => {
    const current = ++request.current
    setSource({ text: mail.t('loading') })
    try {
      const blob = await model.client.download(blobId, name, 'message/rfc822')
      const { text, truncated } = await sourceText(blob)
      if (request.current === current) setSource({ text, whole: truncated ? { blobId, name } : undefined })
    } catch (err) {
      if (request.current === current) {
        setSource(null)
        model.notify(errorText(err), true)
      }
    }
  }
  const saveWhole = ({ blobId, name }: NonNullable<Source['whole']>): void => {
    saveBlob(model, blobId, name, 'message/rfc822').catch((err) => model.notify(errorText(err), true))
  }
  const closeSource = (): void => {
    request.current++
    setSource(null)
  }
  const whole = source?.whole
  const sourceDialog =
    source !== null ? (
      <Dialog title={t('source.title')} onClose={closeSource} wide>
        <pre class="source-view">{source.text}</pre>
        {whole ? (
          <p class="source-truncated">
            <Trans
              ns={mail}
              k="source.truncated"
              values={{ size: SOURCE_LIMIT / 1024 / 1024 }}
              slots={{
                link: (
                  <button type="button" class="link" onClick={() => saveWhole(whole)}>
                    {t('source.download')}
                  </button>
                ),
              }}
            />
          </p>
        ) : null}
        <button type="button" class="link" onClick={closeSource}>
          {t('source.close')}
        </button>
      </Dialog>
    ) : null
  return { showSource, sourceDialog }
}
