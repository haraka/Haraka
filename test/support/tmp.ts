import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const made = new Set<string>()
process.once('exit', () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true })
})

/** a fresh directory under `base` (default the OS temp dir), removed when the process exits */
export function tmpDir(prefix: string, base = os.tmpdir()): string {
  fs.mkdirSync(base, { recursive: true })
  const dir = fs.mkdtempSync(path.join(base, `haraka-v4-${prefix}-`))
  made.add(dir)
  return dir
}

/** writes a tree of files given as { 'a/b.ts': 'text' } */
export function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
}

/** collects everything written to it */
export class Sink {
  text = ''
  write(chunk: string): boolean {
    this.text += chunk
    return true
  }
}
