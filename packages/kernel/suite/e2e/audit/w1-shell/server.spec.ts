import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { useFake } from './fake.ts'
import { expect, test } from './kit.ts'

/** Imported by a computed path so this Playwright program (DOM types) does not type-check the server packages. */
const support = '../../../test/webmail/support/dev-server.ts'

const fake = useFake()

test('WM-SRV-006: the S/MIME trust roots are not served while S/MIME is off', async ({ request }) => {
  const r = await request.get(`${fake.url}/webmail/smime-roots.pem`)
  expect(r.status()).toBe(404)
  expect(((await (await request.get('/webmail/config.json')).json()) as { smime: boolean }).smime).toBe(false)
})

test('WM-SRV-004: with no built app every page but config.json answers 503 and says to retry in 5 seconds', async ({
  request,
}, info) => {
  const empty = info.outputPath('no-app')
  await mkdir(empty, { recursive: true })
  const { devServer } = (await import(support)) as {
    devServer(o: { port: number; count: number; testHooks: boolean; assets: string }): Promise<{
      url: string
      close(): Promise<void>
    }>
  }
  const bare = await devServer({ port: 0, count: 1, testHooks: false, assets: path.resolve(empty) })
  try {
    for (const route of ['/webmail/', '/webmail/manifest.webmanifest', '/webmail/assets/app.js']) {
      const r = await request.get(`${bare.url}${route}`)
      expect(r.status(), route).toBe(503)
      expect(r.headers()['retry-after'], route).toBe('5')
      expect(await r.text(), route).toContain(`webmail unavailable: no index.html in ${path.resolve(empty)}`)
    }
    const config = await request.get(`${bare.url}/webmail/config.json`)
    expect(config.status()).toBe(200)
  } finally {
    await bare.close()
  }
})
