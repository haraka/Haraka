import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after } from 'node:test'
import { createFts5SearchIndex } from '@haraka/search-fts5'
import { searchIndexTests } from '../../../../conformance/search/kit.ts'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fts5-kit-'))
after(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0

searchIndexTests({ name: 'fts5', create: async () => createFts5SearchIndex({ dir: path.join(root, `${n++}`) }) })
