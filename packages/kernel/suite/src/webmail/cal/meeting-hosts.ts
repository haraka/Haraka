import { calendarText as cal } from './calendar.i18n.ts'

export interface MeetingProvider {
  /** The call as the Join button names it, in the current language: "Join <label>". */
  readonly label: string
}

const provider = (name: () => string): MeetingProvider => ({
  get label() {
    return name()
  },
})

const TEAMS = provider(() => cal.t('host.teams'))
const ZOOM = provider(() => cal.t('host.zoom'))
const JITSI = provider(() => cal.t('host.jitsi'))
const GOTO = provider(() => cal.t('host.goto'))

/** A host and its subdomains. Invitations from these providers carry the call only as text. */
const PROVIDERS: readonly (readonly [domain: string, provider: MeetingProvider])[] = [
  ['teams.microsoft.com', TEAMS],
  ['teams.live.com', TEAMS],
  ['zoom.us', ZOOM],
  ['zoom.com', ZOOM],
  ['meet.google.com', provider(() => cal.t('host.meet'))],
  ['webex.com', provider(() => cal.t('host.webex'))],
  ['meet.jit.si', JITSI],
  ['8x8.vc', JITSI],
  ['whereby.com', provider(() => cal.t('host.whereby'))],
  ['gotomeeting.com', GOTO],
  ['gotomeet.me', GOTO],
]

/**
 * The provider whose meeting an http(s) address opens. The parsed hostname is compared whole: a substring match
 * would accept `teams.microsoft.com.evil.example`, and the text before an `@` is userinfo, not the host.
 */
export function meetingProvider(address: string): MeetingProvider | null {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username !== '' || url.password !== '') return null
  const host = url.hostname
  return PROVIDERS.find(([domain]) => host === domain || host.endsWith(`.${domain}`))?.[1] ?? null
}
