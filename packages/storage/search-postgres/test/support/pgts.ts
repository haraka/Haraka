import path from 'node:path'
import { BM25_IMAGE } from '@haraka/search-postgres'
import { docker } from '../../../../../conformance/lib/docker.ts'
import { type PostgresServer, startPostgres } from '../../../../../conformance/store/postgres.ts'

const CONTEXT = path.join(import.meta.dirname, '..', '..', 'docker')

export async function ensureImage(): Promise<void> {
  try {
    await docker(['image', 'inspect', BM25_IMAGE])
  } catch {
    await docker(['build', '-t', BM25_IMAGE, CONTEXT])
  }
}

/** Like `lazyPostgres`, on the pg_textsearch image, which it builds when missing. */
export function lazyPgts(): { url(): Promise<string>; stop(): Promise<void> } {
  let server: Promise<PostgresServer> | undefined
  return {
    async url() {
      server ??= ensureImage().then(() => startPostgres(BM25_IMAGE))
      return (await server).url
    },
    stop: async () => (server ? (await server).stop() : undefined),
  }
}
