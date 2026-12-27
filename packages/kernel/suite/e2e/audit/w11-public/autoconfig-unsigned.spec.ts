import { expect, test } from './fixtures.ts'
import { startAuditSuite } from './global-setup.ts'

/** A server whose certificate files hold nothing, so the Apple profile cannot be signed and goes out as it is. */
let suite: Awaited<ReturnType<typeof startAuditSuite>>
test.beforeAll(async () => {
  suite = await startAuditSuite({ 'tls_cert.pem': '', 'tls_key.pem': '' })
})
test.afterAll(async () => {
  await suite.stop()
})

test('WM-PUB-051: without a usable certificate the profile is served unsigned, as plain XML', async ({ request }) => {
  const res = await request.get(`${suite.base}/mobileconfig?email=alice@suite.test`)
  expect(res.status()).toBe(200)
  expect(res.headers()['content-type']).toBe('application/x-apple-aspen-config')
  expect(res.headers()['content-disposition']).toBe('attachment; filename="suite.test.mobileconfig"')
  const text = (await res.body()).toString('utf8')
  expect(text.startsWith('<?xml')).toBe(true)
  expect(text).toContain('<string>Suite calendars</string>')
  expect(text).toContain('<string>Suite contacts</string>')
})
