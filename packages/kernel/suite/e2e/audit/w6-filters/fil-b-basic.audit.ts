import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { Api } from '../../webmail/files-support.ts'
import { toast } from './fil-b-support.ts'

test.use({ serviceWorkers: 'block' })

/** Imported by a computed path, as the suite's global setup does: this program has DOM types, the server has Node types. */
const server = '../../../test/webmail/support/suite-server.ts'

const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
const BASIC = `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:filenode']

test('WM-FIL-064: in basic sign-in mode a download is buffered; a file over 100 MB is refused with a hint and nothing is fetched', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const { startSuiteServer } = (await import(server)) as {
    startSuiteServer: (files: Record<string, string>) => Promise<{ base: string; stop(): Promise<void> }>
  }
  // a server of its own: the shared one signs in with cookies and refuses files over 60 MB
  const suite = await startSuiteServer({
    'webmail.ini': '[main]\nauth=basic\n',
    'files.ini': '[limits]\nmax_file_size=200MB\n',
  })
  try {
    const session = (await (
      await fetch(`${suite.base}/.well-known/jmap`, { headers: { authorization: BASIC } })
    ).json()) as {
      primaryAccounts: Record<string, string>
      capabilities: Record<string, { maxSizeUpload?: number }>
    }
    const accountId = session.primaryAccounts['urn:ietf:params:jmap:filenode'] as string
    const put = async (name: string, data: Uint8Array): Promise<void> => {
      const up = await fetch(`${suite.base}/jmap/upload/${accountId}/`, {
        method: 'POST',
        headers: { authorization: BASIC, 'content-type': 'application/octet-stream' },
        body: data as BodyInit,
      })
      const { blobId } = (await up.json()) as { blobId: string }
      const res = await fetch(`${suite.base}/jmap/api`, {
        method: 'POST',
        headers: { authorization: BASIC, 'content-type': 'application/json' },
        body: JSON.stringify({
          using: USING,
          methodCalls: [
            ['FileNode/set', { accountId, create: { f: { '@type': 'File', parentId: null, name, blobId } } }, 'a'],
          ],
        }),
      })
      const body = (await res.json()) as { methodResponses: [string, { created?: unknown }, string][] }
      if (body.methodResponses[0]?.[1].created === undefined) throw new Error(`put ${name}: ${JSON.stringify(body)}`)
    }
    const small = Api.bytes(3000, 9)
    await put('small.bin', small)
    await put('huge.bin', new Uint8Array(101 * 1024 * 1024))

    const downloadsOfHuge: string[] = []
    page.on('request', (r) => {
      if (r.url().includes('/jmap/download/') && r.url().includes('huge.bin')) downloadsOfHuge.push(r.url())
    })
    await page.goto(`${suite.base}/webmail/#/files`)
    await page.getByLabel('Email address').fill(ALICE.username)
    await page.getByLabel('Password').fill(ALICE.password)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
    const config = (await (await fetch(`${suite.base}/webmail/config.json`)).json()) as { auth: string }
    expect(config.auth).toBe('basic')

    const row = (name: string) => page.locator(`.files-row[aria-label^="${name},"]`)
    await row('small.bin').click()
    const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('d')])
    expect(download.suggestedFilename()).toBe('small.bin')
    expect(
      createHash('sha256')
        .update(await readFile(await download.path()))
        .digest('hex'),
    ).toBe(createHash('sha256').update(small).digest('hex'))

    let saved = 0
    page.on('download', () => saved++)
    await row('huge.bin').click()
    await page.keyboard.press('d')
    await expect(toast(page)).toHaveText(/^Download this file with the cookie sign-in or WebDAV/)
    await expect(toast(page)).toHaveClass(/error/)
    expect(saved).toBe(0)
    expect(downloadsOfHuge).toEqual([])
  } finally {
    await suite.stop()
  }
})
