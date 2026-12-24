import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { archiveFixture } from '../../test/lists/archive-fixture.ts'

/** The archive with one HTML post, served on an OS-chosen port; workers read the URL from LISTS_E2E_URL. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const archive = await archiveFixture()
  await archive.post(
    [
      'From: Eve <eve@example.com>',
      'Subject: Shiny',
      'Message-ID: <h1@example.com>',
      'Content-Type: multipart/alternative; boundary=a',
      '',
      '--a',
      'Content-Type: text/plain',
      '',
      'Plain version, write to eve.long@example.com',
      '--a',
      'Content-Type: text/html',
      '',
      '<p><b>Rich</b> version, write to <a href="mailto:eve.long&#x40;example.com">eve.long&#x40;example.com</a></p>',
      '<img src="https://tracker.example/pixel.gif"><script>window.parent.pwned = 1</script>',
      '--a--',
    ].join('\n'),
    Date.UTC(2026, 11, 9, 12),
  )
  await archive.post(
    [
      'From: Eve <eve@example.com>',
      'Subject: Long',
      'Message-ID: <h2@example.com>',
      'Content-Type: text/html',
      '',
      Array.from({ length: 80 }, (_, i) => `<p>Paragraph ${i + 1}</p>`).join(''),
    ].join('\n'),
    Date.UTC(2026, 11, 9, 13),
  )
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
  const server = http.createServer(async (req, res) => {
    const response = await archive.handler(
      new Request(`http://${req.headers.host}${req.url}`, { headers: req.headers as Record<string, string> }),
    )
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  process.env.LISTS_E2E_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await archive.close()
  }
}
