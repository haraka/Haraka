import { test } from 'node:test'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadCoverageConfig, sourceFiles } from '../tools/coverage/config.ts'

/**
 * node:test coverage counts only files a test loads, so an untested file would not lower the number (00 §3.2.13).
 * Loading every measured file puts each one in the report. A file must therefore be importable without side effects:
 * CLIs run their main only under `import.meta.main`.
 */
for (const file of sourceFiles(loadCoverageConfig())) {
  test(`loads ${file}`, async () => {
    await import(pathToFileURL(path.resolve(file)).href)
  })
}
