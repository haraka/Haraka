import type { Infer, Shape } from '@haraka/config/schema'
import type { RuntimeConfig } from './runtime-config.ts'

export type { RuntimeConfig }

/** `admin.ini`. The app reads `[main]` (except `assets`) at runtime from `<prefix>/config.json`. */
export const adminConfigShape = {
  main: {
    /** The app title on a Host that is not one of the server's names; on one of them the app is `<host> admin`. */
    title: 'string=Haraka Admin',
    /** Where the sign-in endpoints live. */
    auth_url: 'string=/auth',
    /** The admin API. */
    api_url: 'string=/api/v1',
    /** The webmail, linked from the header when it answers there; empty = no link. */
    webmail_url: 'string=/webmail/',
    /** The built app; empty = this package's `ui-dist`, built at start when missing. */
    assets: 'string=',
  },
  csp: {
    /** Extra `connect-src` origins, for an API on another origin. */
    connect: 'list=',
  },
} as const satisfies Shape

export type AdminConfig = Infer<typeof adminConfigShape>

/** `title` is `[main] title`, or the request's host where the app is named after it. */
export function runtimeConfig(c: AdminConfig, title = c.main.title): RuntimeConfig {
  return { title, authUrl: c.main.auth_url, apiUrl: c.main.api_url, webmailUrl: c.main.webmail_url }
}

/** The app page's CSP: no inline script or style, no framing, no forms posting anywhere, API calls to self only. */
export function appCsp(c: AdminConfig): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    `connect-src ${["'self'", ...c.csp.connect].join(' ')}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join('; ')
}
