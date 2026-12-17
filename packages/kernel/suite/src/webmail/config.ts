import type { Infer, Shape } from '@haraka/config/schema'
import type { RuntimeConfig } from './runtime-config.ts'

export type { RuntimeConfig }

/** `webmail.ini`. The app reads the `[main]` values at runtime from `<prefix>/config.json`. */
export const webmailConfigShape = {
  main: {
    /** The app title on a Host that is not one of the server's names; on one of them the app is `<host> mail`. */
    title: 'string=Haraka Webmail',
    /** The JMAP session resource (RFC 8620 §2.2). Another origin must also be listed in `[csp] connect`. */
    session_url: 'string=/.well-known/jmap',
    /** Where the sign-in endpoints live (`POST <auth_url>/login`, `GET <auth_url>/session`, `POST <auth_url>/logout`). */
    auth_url: 'string=/auth',
    /** `cookie`: sign in through `auth_url`; `basic`: HTTP Basic straight to JMAP. */
    auth: 'enum:cookie|basic=cookie',
    /** How long a sent message can still be recalled before it goes out; 0 turns undo off. */
    undo_send: { type: 'duration', default: '10s', min: 0, max: 60_000 },
    /** The admin UI: account settings for every user, the admin panel for admins; empty = no links. */
    admin_url: 'string=/admin/',
    /** The built app; empty = this package's `ui-dist`, built at start when missing. */
    assets: 'string=',
  },
  csp: {
    /** Extra `connect-src` origins (a JMAP server on another origin). */
    connect: 'list=',
  },
  smime: {
    /** S/MIME in the app: certificates in Settings, signed and encrypted mail read and sent. */
    enabled: 'bool=false',
  },
  images: {
    /** CIDRs the remote-image proxy may fetch from although not public (an image server on the LAN, tests). */
    allow: 'list=',
  },
} as const satisfies Shape

export type WebmailConfig = Infer<typeof webmailConfigShape>

/** `title` is `[main] title`, or the request's host where the app is named after it. */
export function runtimeConfig(c: WebmailConfig, title = c.main.title): RuntimeConfig {
  return {
    title,
    sessionUrl: c.main.session_url,
    authUrl: c.main.auth_url,
    auth: c.main.auth,
    undoSendMs: c.main.undo_send,
    adminUrl: c.main.admin_url,
    smime: c.smime.enabled,
  }
}

/**
 * The app page's CSP. The message frame is `srcdoc`, so it inherits this policy on top of its own: images allow
 * any scheme (the frame's policy allows only the image proxy) and styles allow inline.
 */
export function appCsp(c: WebmailConfig): string {
  const connect = ["'self'", ...c.csp.connect].join(' ')
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "font-src 'self' data:",
    `connect-src ${connect}`,
    "frame-src 'self' blob:",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join('; ')
}
