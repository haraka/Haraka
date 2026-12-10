import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { killHard, spawnServer, type ServerCommand } from './spawn.ts'
import type { ImapSystem } from '../model/imap.ts'

/**
 * An IMAP + LMTP server process with its own empty data directory. `restart` is a kill -9 and a start on the same
 * data, so a model test's restart step is also a crash test.
 */
export function commandSystem(makeCommand: (dataDir: string) => ServerCommand): () => Promise<ImapSystem> {
  return async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-v4-model-'))
    const cmd = makeCommand(dataDir)
    const launch = async (): Promise<ImapSystem> => {
      const s = await spawnServer<{ imapPort: number; lmtpPort: number }>(cmd)
      return {
        ...s.endpoints,
        restart: async () => {
          await killHard(s.child)
          return launch()
        },
        close: async () => {
          await killHard(s.child)
          fs.rmSync(dataDir, { recursive: true, force: true })
        },
      }
    }
    return launch()
  }
}
