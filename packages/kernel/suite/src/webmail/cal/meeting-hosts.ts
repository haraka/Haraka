export interface MeetingProvider {
  /** The call as the Join button names it: "Join <label>". */
  readonly label: string
}

const TEAMS = { label: 'Microsoft Teams meeting' }
const ZOOM = { label: 'Zoom meeting' }
const JITSI = { label: 'Jitsi meeting' }
const GOTO = { label: 'GoTo meeting' }

/** A host and its subdomains. Invitations from these providers carry the call only as text. */
const PROVIDERS: readonly (readonly [domain: string, provider: MeetingProvider])[] = [
  ['teams.microsoft.com', TEAMS],
  ['teams.live.com', TEAMS],
  ['zoom.us', ZOOM],
  ['zoom.com', ZOOM],
  ['meet.google.com', { label: 'Google Meet' }],
  ['webex.com', { label: 'Webex meeting' }],
  ['meet.jit.si', JITSI],
  ['8x8.vc', JITSI],
  ['whereby.com', { label: 'Whereby meeting' }],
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
