import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { runLoad } from '../smtpgen/generate.ts'

const exec = promisify(execFile)

/**
 * The load generator on another host: `ssh <target> node <tree>/bench/smtpgen/cli.ts host=<server> …`, its JSON
 * summary parsed here. Server and generator on separate machines is 05 §8.4 item 5.
 */
export function sshLoad(target: string, tree: string, serverHost: string, ssh = 'ssh'): typeof runLoad {
  return async (opt) => {
    const args = Object.entries({ ...opt, host: serverHost }).map(
      ([k, v]) => `${k}=${typeof v === 'boolean' ? Number(v) : v}`,
    )
    const { stdout } = await exec(ssh, [target, `cd ${tree} && node bench/smtpgen/cli.ts ${args.join(' ')}`], {
      maxBuffer: 64 * 2 ** 20,
    })
    return JSON.parse(stdout)
  }
}
