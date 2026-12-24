import { createHash } from 'node:crypto'
import { loadCatalogs, type Locale } from 'haraka/i18n'
import type { ClientSettings } from './config.ts'
import { profileNames } from './mobileconfig.i18n.ts'
import { escapeXml as x } from './xml.ts'

/** A stable UUID from a name, so a downloaded profile replaces the earlier one instead of adding a second account. */
export function nameUuid(name: string): string {
  const h = createHash('sha256').update(name).digest()
  h[6] = ((h[6] as number) & 0x0f) | 0x80
  h[8] = ((h[8] as number) & 0x3f) | 0x80
  const hex = h.subarray(0, 16).toString('hex').toUpperCase()
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

type PlistValue = string | number | boolean | readonly PlistValue[] | { readonly [k: string]: PlistValue }

function plist(v: PlistValue, indent: string): string {
  if (typeof v === 'string') return `${indent}<string>${x(v)}</string>`
  if (typeof v === 'number') return `${indent}<integer>${v}</integer>`
  if (typeof v === 'boolean') return `${indent}<${v}/>`
  const inner = `${indent}  `
  if (Array.isArray(v)) return [`${indent}<array>`, ...v.map((e) => plist(e, inner)), `${indent}</array>`].join('\n')
  const entries = Object.entries(v as { readonly [k: string]: PlistValue })
  return [
    `${indent}<dict>`,
    ...entries.flatMap(([k, e]) => [`${inner}<key>${x(k)}</key>`, plist(e, inner)]),
    `${indent}</dict>`,
  ].join('\n')
}

/** Loads the French names of the profile's accounts; English is built in. */
export const loadProfileText = (locale: Locale) => loadCatalogs(locale, [profileNames.name])

/**
 * An unsigned Apple configuration profile (Apple's Configuration Profile Reference, github.com/apple/device-management)
 * that sets up mail (`com.apple.mail.managed`), calendars (`com.apple.caldav.account`) and contacts
 * (`com.apple.carddav.account`) in one install. iOS and macOS warn that it is unsigned and ask for the password (an
 * app password) per account. Null when there is nothing to describe. The names of the calendar and contact accounts
 * are in `locale`, whose catalog {@link loadProfileText} has loaded.
 */
export function mobileconfig(s: ClientSettings, email: string, locale: Locale = 'en'): string | null {
  const domain = email.slice(email.lastIndexOf('@') + 1)
  const reverse = domain.split('.').reverse().join('.')
  const label = s.name || domain
  const ids = (kind: string) => ({
    PayloadIdentifier: `${reverse}.${kind}.${nameUuid(`${email}/${kind}`)}`,
    PayloadUUID: nameUuid(`${email}/${kind}`),
  })
  const payloads: Record<string, PlistValue>[] = []
  const incoming = s.imap ?? s.pop3
  const outgoing = s.submission[0]
  if (incoming && outgoing)
    payloads.push({
      PayloadType: 'com.apple.mail.managed',
      PayloadVersion: 1,
      ...ids('mail'),
      PayloadDisplayName: label,
      EmailAccountDescription: label,
      EmailAccountName: email,
      EmailAccountType: s.imap ? 'EmailTypeIMAP' : 'EmailTypePOP',
      EmailAddress: email,
      IncomingMailServerHostName: incoming.host,
      IncomingMailServerPortNumber: incoming.port,
      IncomingMailServerUseSSL: true,
      IncomingMailServerAuthentication: 'EmailAuthPassword',
      IncomingMailServerUsername: email,
      OutgoingMailServerHostName: outgoing.host,
      OutgoingMailServerPortNumber: outgoing.port,
      OutgoingMailServerUseSSL: true,
      OutgoingMailServerAuthentication: 'EmailAuthPassword',
      OutgoingMailServerUsername: email,
      OutgoingPasswordSameAsIncomingPassword: true,
      PreventMove: false,
      PreventAppSheet: false,
      SMIMEEnabled: false,
      allowMailDrop: true,
    })
  if (s.dav) {
    // The principal URL is the context path: the account id is not exposed to an unauthenticated download, and the
    // client finds its principal there with DAV:current-user-principal (RFC 6764 §6, step 5).
    for (const [kind, prefix, what] of [
      ['caldav', 'CalDAV', 'calendars'],
      ['carddav', 'CardDAV', 'contacts'],
    ] as const) {
      const description = profileNames.in(locale).t(what, { name: label })
      payloads.push({
        PayloadType: `com.apple.${kind}.account`,
        PayloadVersion: 1,
        ...ids(kind),
        PayloadDisplayName: description,
        [`${prefix}AccountDescription`]: description,
        [`${prefix}HostName`]: s.dav.host,
        [`${prefix}Port`]: s.dav.port,
        [`${prefix}UseSSL`]: s.dav.secure,
        [`${prefix}PrincipalURL`]: s.dav.url,
        [`${prefix}Username`]: email,
      })
    }
  }
  if (payloads.length === 0) return null
  const profile = {
    PayloadContent: payloads,
    PayloadDisplayName: `${label} (${email})`,
    PayloadIdentifier: `${reverse}.profile.${nameUuid(email)}`,
    PayloadRemovalDisallowed: false,
    PayloadType: 'Configuration',
    PayloadUUID: nameUuid(email),
    PayloadVersion: 1,
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    plist(profile, ''),
    '</plist>',
    '',
  ].join('\n')
}
