import type { SmimeStorage, Table } from '../../src/webmail/state/smime.ts'

const VERSION = 1

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}

/**
 * S/MIME state in IndexedDB, one database per user so people sharing a browser keep apart. The private keys in it
 * are sealed under the user's passphrase (`src/smime/vault.ts`).
 */
export function indexedDbStorage(username: () => string): SmimeStorage {
  let db: Promise<IDBDatabase> | undefined
  const open = (): Promise<IDBDatabase> => {
    db ??= new Promise((resolve, reject) => {
      const r = indexedDB.open(`haraka-smime:${username()}`, VERSION)
      r.onupgradeneeded = () => {
        for (const name of ['identities', 'certs']) r.result.createObjectStore(name, { keyPath: 'fingerprint' })
      }
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
    return db
  }
  const table = <T>(name: 'identities' | 'certs'): Table<T> => {
    const store = async (mode: IDBTransactionMode) => (await open()).transaction(name, mode).objectStore(name)
    return {
      all: async () => request((await store('readonly')).getAll() as IDBRequest<T[]>),
      put: async (v) => void (await request((await store('readwrite')).put(v))),
      delete: async (fp) => void (await request((await store('readwrite')).delete(fp))),
    }
  }
  return { identities: table('identities'), certs: table('certs') }
}
