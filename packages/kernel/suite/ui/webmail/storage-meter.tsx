import type { JSX } from 'preact'
import { formatSize } from '../../src/webmail/format.ts'
import { meterLevel, meterShare } from '../../src/webmail/quota.ts'
import { useT } from './i18n.tsx'
import { shell } from './shell.i18n.ts'

/**
 * How much of the storage limit is used: a bar that turns to a warning colour from 80 % and to the error colour from
 * 95 % (the thresholds are in quota.ts). `label` names what it measures and `text` is the line under it.
 */
export function StorageMeter({
  used,
  limit,
  label,
  text,
}: {
  used: number
  limit: number
  label: string
  text: string
}): JSX.Element {
  const t = useT(shell)
  const level = meterLevel({ used, limit })
  const note =
    used >= limit
      ? t('quota.level.full')
      : { ok: '', warn: t('quota.level.warn'), critical: t('quota.level.critical') }[level]
  const amounts = t('quota.title', { used: formatSize(used), limit: formatSize(limit) })
  return (
    <div class={`quota ${level}`} title={note === '' ? amounts : `${amounts}, ${note}`}>
      {/* biome-ignore lint/a11y/useSemanticElements: a <meter> takes the colours of its three levels only through engine-specific pseudo-elements */}
      <div
        class="meter"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={used}
        aria-valuetext={note === '' ? text : `${text}, ${note}`}
      >
        <div class="meter-fill" style={{ width: `${meterShare({ used, limit }) * 100}%` }} />
      </div>
      <span class="muted">{text}</span>
    </div>
  )
}
