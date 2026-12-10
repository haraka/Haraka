/** What the app fetches at start from `<prefix>/config.json`. No secrets: it is served without authentication. */
export interface RuntimeConfig {
  readonly title: string
  /** s-auth's web session endpoints (`POST <authUrl>/login`, `GET <authUrl>/session`, ...). */
  readonly authUrl: string
  /** The admin API root (`/api/v1`): directory, me, bans, onboard, and the server's queue/metrics routes. */
  readonly apiUrl: string
  /** The webmail (`admin.ini [main] webmail_url`); empty = none. */
  readonly webmailUrl: string
}
