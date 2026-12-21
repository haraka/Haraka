import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { FilesModel } from '../../src/webmail/state/files.ts'
import { fixture } from './support/fixture.ts'

const ui = fileURLToPath(new URL('../../ui/webmail/', import.meta.url))

/** The sources of the Files screen: names, rows, dialogs, the tray, the sidebar and the menus. */
async function filesSources(): Promise<[string, string][]> {
  const names = (await readdir(ui)).filter((f) => /^(files|upload-tray).*\.tsx?$/.test(f))
  return Promise.all(names.map(async (f) => [f, await readFile(path.join(ui, f), 'utf8')] as [string, string]))
}

test('the Files UI creates no img, iframe, object, embed, video or audio element and no dangerouslySetInnerHTML', async () => {
  const sources = await filesSources()
  assert.ok(sources.length >= 5)
  for (const [file, text] of sources) {
    assert.doesNotMatch(text, /<(img|iframe|object|embed|video|audio|picture|source)[\s>/]/i, file)
    assert.doesNotMatch(
      text,
      /dangerouslySetInnerHTML|innerHTML|createObjectURL|target="_blank"|target: '_blank'/,
      file,
    )
  }
})

test('a file is only ever fetched through a plain download link or the one saveFile path', async () => {
  const sources = await filesSources()
  const body = sources.map(([, t]) => t).join('\n')
  // the download goes to the browser as an attachment link; basic sign-in saves the blob the client fetched
  assert.match(body, /a\.download = node\.name/)
  assert.match(body, /'application\/octet-stream'/)
  assert.doesNotMatch(body, /window\.open\(|location\.(assign|href)\s*=\s*(url|files\.downloadUrl)/)
})

test('download URLs ask for application/octet-stream whatever the file claims, and encode the name', async () => {
  const f = await fixture(1)
  try {
    const model = new FilesModel(f.client)
    await f.client.connect()
    const node = {
      id: 'F1',
      '@type': 'File',
      parentId: null,
      name: 'a b/c?.html',
      blobId: 'Bb1',
      mediaType: 'text/html',
    } as const
    const url = model.downloadUrl(node) as string
    assert.match(url, /\/Bb1\/a%20b%2Fc%3F\.html\?type=application%2Foctet-stream$/)
    const svg = model.downloadUrl({ ...node, name: 'x.svg', mediaType: 'image/svg+xml' }) as string
    assert.match(svg, /type=application%2Foctet-stream$/)
  } finally {
    await f.close()
  }
})
