import type { HookRequest, HookResponse, RegistrationRequest } from '@haraka/core'
export const req: HookRequest = {
  stage: 'data',
  action: 'accept',
  decidedBy: 'mta',
  response: { code: 250, enhancedCode: '2.0.0', message: 'Queued as 4F2A31B0C9' },
  timestamp: '2026-10-28T16:30:00Z',
  timeoutMs: 4200,
  session: {
    id: '01JB',
    startedAt: '2026-10-28T16:29:58Z',
    client: { ip: '192.0.2.100', port: 54321, ptr: 'mail.example.org', ehlo: 'mail.example.org', asn: 64496 },
    server: { name: 'mx1.example.com', ip: '198.51.100.25', port: 25 },
    tls: { version: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384', peerCertificate: null },
    auth: null,
    counters: { commands: 5, transactions: 1, pregreetBytes: 0 },
  },
  envelope: {
    from: { address: 'sender@example.org', parameters: { SIZE: '2048', BODY: '8BITMIME' } },
    to: [
      {
        address: 'bob@example.com',
        parameters: {},
        status: 'accepted',
        decidedBy: 'mta',
        response: { code: 250, message: 'OK' },
      },
    ],
  },
  message: {
    size: 2048,
    subject: 'Meeting Tomorrow',
    headers: [{ name: 'From', value: ' Sender <sender@example.org>' }],
    bodyValues: { '1': { value: 'x', isEncodingProblem: false, isTruncated: false } },
  },
  senderAuth: { iprev: 'pass', spfMailFrom: 'pass', dkim: 'pass', dkim2: 'none', dmarc: 'pass' },
  ext: { 'org.example.spam': { score: 0.4 }, 'com.harakamail': { relaying: false } },
}
export const patch: HookResponse = [
  { op: 'replace', path: '/action', value: 'reject' },
  { op: 'test', path: '/envelope/to/0/route/name', value: null },
]
export const reg: RegistrationRequest = {
  name: 'mx1',
  label: 'spam',
  timeoutMs: 5000,
  serialization: 'application/json',
  subscriptions: [
    {
      stages: ['data'],
      filter: { authenticated: false },
      properties: ['/session'],
      grants: [{ path: '/action' }, { path: '/response/delayMs', max: 30000 }],
      onFailure: 'continue',
    },
    {
      stages: ['route'],
      filter: { envelopeTo: '*@partner.example' },
      properties: ['/envelope'],
      grants: [{ path: '/envelope/to/*/route/name', values: ['vpn-partner'] }],
      onFailure: 'tempfail',
    },
  ],
}
