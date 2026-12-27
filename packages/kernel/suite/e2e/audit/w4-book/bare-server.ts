import { cp, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The suite as `suite-server.ts` starts it, but with no video provider loaded (that helper always registers the fake
 * one). It is imported by a computed path so this Playwright program does not type-check the server packages.
 */
const repo = fileURLToPath(new URL('../../../../../../', import.meta.url))
const suiteModule = 'haraka-suite'

export interface BareServer {
  readonly base: string
  stop(): Promise<void>
}

export async function startServerWithoutVideo(): Promise<BareServer> {
  const root = await mkdtemp(path.join(tmpdir(), 'webmail-audit-novideo-'))
  try {
    await cp(path.join(repo, 'examples/suite'), root, { recursive: true })
    await symlink(path.join(repo, 'node_modules'), path.join(root, 'node_modules'))
    const dir = path.join(root, 'config')
    for (const file of await readdir(dir)) {
      if (!file.endsWith('.ini')) continue
      const text = await readFile(path.join(dir, file), 'utf8')
      await writeFile(
        path.join(dir, file),
        text
          .replace(/^port=\d+$/gm, 'port=0')
          .replace(/=127\.0\.0\.1:\d+$/gm, '=127.0.0.1:0')
          .replaceAll('../../.work/suite/', `${root}/data/`),
      )
    }
    await rm(path.join(dir, 'jmap.ini'), { force: true })
    await writeFile(path.join(dir, 'jmap.ini'), '[booking]\nper_ip=0\n')
    await writeFile(path.join(dir, 'log.ini'), '[main]\nlevel=warn\n')
    await writeFile(
      path.join(dir, 'auth.ini'),
      `${await readFile(path.join(dir, 'auth.ini'), 'utf8')}\n[main]\nscrypt_cost=10\n`,
    )
    const { createServer } = (await import(suiteModule)) as {
      createServer(o: { config: { dir: string } }): Promise<{
        listen(): Promise<void>
        close(): Promise<void>
        http: { port: number } | null
      }>
    }
    const server = await createServer({ config: { dir } })
    await server.listen()
    if (server.http === null) throw new Error('no HTTP listener')
    return {
      base: `http://127.0.0.1:${server.http.port}`,
      stop: async () => {
        await server.close()
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (err) {
    await rm(root, { recursive: true, force: true })
    throw err
  }
}
