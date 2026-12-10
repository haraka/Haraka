import type { ClientSettings, Endpoint } from './config.ts'
import { escapeXml as x } from './xml.ts'

const socketType = (e: Endpoint) => (e.tls === 'implicit' ? 'SSL' : 'STARTTLS')

function server(kind: 'incomingServer' | 'outgoingServer', type: string, e: Endpoint): string {
  return [
    `    <${kind} type="${type}">`,
    `      <hostname>${x(e.host)}</hostname>`,
    `      <port>${e.port}</port>`,
    `      <socketType>${socketType(e)}</socketType>`,
    '      <authentication>password-cleartext</authentication>',
    '      <username>%EMAILADDRESS%</username>',
    `    </${kind}>`,
  ].join('\n')
}

function davEntry(kind: 'addressBook' | 'calendar', type: string, url: string): string {
  return [
    `  <${kind} type="${type}">`,
    '    <username>%EMAILADDRESS%</username>',
    '    <authentication>http-basic</authentication>',
    `    <serverURL>${x(url)}</serverURL>`,
    `  </${kind}>`,
  ].join('\n')
}

/**
 * Thunderbird's autoconfig file (the "config-v1.1.xml" format, wiki.mozilla.org/Thunderbird:Autoconfiguration).
 * Logins are the full address. `<addressBook>` and `<calendar>` are siblings of `<emailProvider>`
 * (Thunderbird:Autoconfiguration:ConfigFileFormat).
 */
export function mozillaConfig(s: ClientSettings, domain: string): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<clientConfig version="1.1">',
    `  <emailProvider id="${x(domain)}">`,
    `    <domain>${x(domain)}</domain>`,
    `    <displayName>${x(s.name || domain)}</displayName>`,
    `    <displayShortName>${x(s.name || domain)}</displayShortName>`,
  ]
  if (s.imap) lines.push(server('incomingServer', 'imap', s.imap))
  if (s.pop3) lines.push(server('incomingServer', 'pop3', s.pop3))
  for (const e of s.submission) lines.push(server('outgoingServer', 'smtp', e))
  lines.push('  </emailProvider>')
  if (s.dav) lines.push(davEntry('addressBook', 'carddav', s.dav.url), davEntry('calendar', 'caldav', s.dav.url))
  lines.push('</clientConfig>', '')
  return lines.join('\n')
}
