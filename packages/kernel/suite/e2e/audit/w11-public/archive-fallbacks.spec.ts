import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from './fixtures.ts'

/**
 * The real server refuses a message with no From (550), so the archive's fallback for an unknown author is reached only
 * through the stand-alone archive of test/lists (in-memory store), which takes any bytes.
 */
const fixture = '../../../test/lists/archive-fixture.ts'

interface Archive {
  post(raw: string, date: number): Promise<void>
  handler(request: Request): Promise<Response>
  close(): Promise<void>
}

let archive: Archive
let server: http.Server
let origin = ''

test.beforeAll(async () => {
  const { archiveFixture } = (await import(fixture)) as { archiveFixture: () => Promise<Archive> }
  archive = await archiveFixture()
  await archive.post(
    [
      'Message-ID: <h3@example.com>',
      'Content-Type: multipart/mixed; boundary=m',
      '',
      '--m',
      'Content-Type: text/plain',
      '',
      'Just a body.',
      '--m',
      'Content-Type: application/octet-stream',
      'Content-Disposition: attachment',
      '',
      'x'.repeat(1536),
      '--m--',
    ].join('\n'),
    Date.UTC(2026, 11, 9, 14),
  )
  server = http.createServer(async (req, res) => {
    const response = await archive.handler(
      new Request(`http://${req.headers.host}${req.url}`, { headers: req.headers as Record<string, string> }),
    )
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
test.afterAll(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await archive.close()
})

test('WM-PUB-038: a post with no subject, no author and an unnamed attachment shows the fallbacks', async ({
  page,
}) => {
  await page.goto(`${origin}/lists/team@example.com/archive/msg/h3@example.com`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('(no subject)')
  await expect(page.locator('article .meta')).toContainText('unknown')
  await expect(page.locator('article')).toContainText('unnamed (application/octet-stream, 1.5 KB)')
})
