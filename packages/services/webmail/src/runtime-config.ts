/** What the app fetches at start from `<prefix>/config.json`. No secrets: it is served without authentication. */
export interface RuntimeConfig {
  readonly title: string
  readonly sessionUrl: string
  readonly authUrl: string
  readonly auth: 'cookie' | 'basic'
  readonly undoSendMs: number
  /** The admin UI (`webmail.ini [main] admin_url`); empty = none. */
  readonly adminUrl: string
  /** S/MIME is on (`webmail.ini [smime] enabled`); the trust roots are at `<prefix>/smime-roots.pem`. */
  readonly smime: boolean
}
