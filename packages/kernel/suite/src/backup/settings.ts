import { type ConfigLoader, type Infer, schema } from '@haraka/config/schema'

type StoreShape = typeof import('../store-service.ts').storeShape
export type StoreSettings = Infer<StoreShape>

/** store.ini as the service reads it; loaded on demand, as the store service pulls in most of the suite. */
export async function storeSettings(loader: ConfigLoader): Promise<StoreSettings> {
  const { storeShape } = await import('../store-service.ts')
  return (await loader.load('store.ini', schema(storeShape))).current().value
}
