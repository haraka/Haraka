/** One request on an IndexedDB object store, settled when its transaction is. The store is made on the first open. */
export function idbRequest(
  database: string,
  store: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(database, 1)
    open.onupgradeneeded = () => open.result.createObjectStore(store)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction(store, mode)
      const req = run(tx.objectStore(store))
      tx.oncomplete = () => {
        db.close()
        resolve(req.result)
      }
      tx.onerror = tx.onabort = () => {
        db.close()
        reject(tx.error)
      }
    }
  })
}
