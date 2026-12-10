import type { ClientSettings, Endpoint } from './config.ts'
import { escapeXml as x } from './xml.ts'

const RESPONSE_NS = 'http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006'
export const OUTLOOK_SCHEMA = 'http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a'

export interface PoxRequest {
  readonly email: string | null
  readonly schema: string | null
}

/**
 * The trimmed text of the first `<name>` (any prefix) whose next tag is its end tag. A scan from each start tag to
 * the next `<`: one regex for the whole element was cubic on a run of white space (the body is unauthenticated).
 */
function tag(body: string, name: string): string | null {
  const open = new RegExp(`<(?:\\w+:)?${name}>`, 'g')
  const close = new RegExp(`</(?:\\w+:)?${name}>`, 'y')
  for (let m = open.exec(body); m !== null; m = open.exec(body)) {
    const start = m.index + m[0].length
    const lt = body.indexOf('<', start)
    if (lt < 0) return null
    close.lastIndex = lt
    if (close.test(body)) return body.slice(start, lt).trim()
    open.lastIndex = lt
  }
  return null
}

/** The two fields of an Autodiscover POX request this server reads ([MS-OXDSCLI] 2.2.3). */
export function parsePoxRequest(body: string): PoxRequest {
  return { email: tag(body, 'EMailAddress'), schema: tag(body, 'AcceptableResponseSchema') }
}

function protocol(type: 'IMAP' | 'POP3' | 'SMTP', e: Endpoint, login: string): string {
  return [
    '      <Protocol>',
    `        <Type>${type}</Type>`,
    `        <Server>${x(e.host)}</Server>`,
    `        <Port>${e.port}</Port>`,
    '        <DomainRequired>off</DomainRequired>',
    `        <LoginName>${x(login)}</LoginName>`,
    '        <SPA>off</SPA>',
    `        <SSL>on</SSL>`,
    `        <Encryption>${e.tls === 'implicit' ? 'SSL' : 'TLS'}</Encryption>`,
    '        <AuthRequired>on</AuthRequired>',
    ...(type === 'SMTP' ? ['        <UsePOPAuth>off</UsePOPAuth>', '        <SMTPLast>off</SMTPLast>'] : []),
    '      </Protocol>',
  ].join('\n')
}

/** Outlook's POX settings answer (responseschema 2006a): IMAP/POP3 and SMTP with the full address as login. */
export function autodiscoverXml(s: ClientSettings, email: string): string {
  const protocols = [
    ...(s.imap ? [protocol('IMAP', s.imap, email)] : []),
    ...(s.pop3 ? [protocol('POP3', s.pop3, email)] : []),
    ...(s.submission[0] ? [protocol('SMTP', s.submission[0], email)] : []),
  ]
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<Autodiscover xmlns="${RESPONSE_NS}">`,
    `  <Response xmlns="${OUTLOOK_SCHEMA}">`,
    `    <User><DisplayName>${x(email)}</DisplayName></User>`,
    '    <Account>',
    '      <AccountType>email</AccountType>',
    '      <Action>settings</Action>',
    ...protocols,
    '    </Account>',
    '  </Response>',
    '</Autodiscover>',
    '',
  ].join('\n')
}

/** The POX error answer: 600 Invalid Request, 601 the requested schema is not available. */
export function autodiscoverError(code: 600 | 601, message: string): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<Autodiscover xmlns="${RESPONSE_NS}">`,
    '  <Response>',
    `    <Error Time="${new Date().toISOString().slice(11, 19)}" Id="1">`,
    `      <ErrorCode>${code}</ErrorCode>`,
    `      <Message>${x(message)}</Message>`,
    '      <DebugData />',
    '    </Error>',
    '  </Response>',
    '</Autodiscover>',
    '',
  ].join('\n')
}
