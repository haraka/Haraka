import type { createServer } from 'haraka'

type Config = Parameters<typeof createServer>[0]['config']

export const libraryConfig: Config = {
  smtp: { main: { host_list: 'example.com' }, 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } },
  http: { main: { enabled: false } },
  log: { main: { level: 'emerg' } },
  me: 'mx.test',
  plugins: ['dnsbl_lite', 'capture'],
  dnsbl_lite: { main: { max: 5 }, routes: { '203.0.113.': 'Listed here' } },
  'dnsbl_lite.zones': ['203.0.113.', '198.51.100.'],
  'dnsbl_lite.aliases.json': { aliases: { 'sales@example.com': 'bob@example.com' } },
}
