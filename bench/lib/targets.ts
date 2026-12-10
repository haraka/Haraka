import fs from 'node:fs'
import path from 'node:path'
import type { ServerCommand } from './server.ts'
import { harakaBin, instances, v3Dir } from './v3.ts'

/** a server under test. `prepare` returns how to start it with a plugin set, or why it cannot run here */
export interface Target {
  name: string
  prepare(plugins: string, statsDir: string): { command: ServerCommand; port: number } | { unavailable: string }
}

export function v3Target(root = path.join(v3Dir, 'work'), bin = harakaBin): Target {
  return {
    name: 'v3',
    prepare(plugins, statsDir) {
      const inst = instances.find((i) => i.name === plugins)
      if (!inst) return { unavailable: `no v3 instance for plugin set "${plugins}"` }
      const dir = path.join(root, inst.name)
      if (!fs.existsSync(bin) || !fs.existsSync(dir))
        return { unavailable: 'Haraka v3 not set up: run npm run bench:setup' }
      return {
        port: inst.port,
        command: { command: process.execPath, args: [bin, '-c', dir], env: { PERFSTATS_DIR: statsDir } },
      }
    },
  }
}

/** the v4 build plugs in here: a server command per plugin set, writing perfstats samples to statsDir */
export const v4Target: Target = {
  name: 'v4',
  prepare: () => ({ unavailable: 'the v4 server is not built yet' }),
}
