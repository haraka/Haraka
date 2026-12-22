import { queueSchema, readServices } from 'haraka/config'
import type { ConfigLoader } from '@haraka/config/schema'
import { suppressionSchema } from 'haraka/suppression'
import { bulkInjectSchema } from 'haraka/bulk-inject'
import { storeSettings } from './settings.ts'

/**
 * The drivers the config selects for what persists, as `<kind>:<name>`: a backup refuses to run unless a contributor
 * covers each (or `[backup] skip` names it). Only the services that run count; `memory` keeps nothing.
 */
export async function configuredDrivers(loader: ConfigLoader): Promise<string[]> {
  const services = new Set(await readServices(loader))
  const out: string[] = []
  const add = (kind: string, name: string) => name === 'memory' || out.push(`${kind}:${name}`)
  if (services.has('store')) {
    const store = await storeSettings(loader)
    add('store.driver', store.main.driver)
    add('store.blob', store.main.blob)
  }
  if (services.has('auth')) {
    const { authConfigSchema } = await import('../auth/config.ts')
    add('directory', (await loader.load('auth.ini', authConfigSchema)).current().value.directory.backend)
  }
  if (services.has('lists')) {
    const { listsSchema } = await import('../lists-service.ts')
    add('lists', (await loader.load('lists.ini', listsSchema)).current().value.store.backend)
  }
  const queue = (await loader.load('queue.ini', queueSchema)).current().value.main.store
  add('queue', queue)
  if (services.has('suppression')) {
    const store = (await loader.load('suppression.ini', suppressionSchema)).current().value.main.store
    add('suppression', store === 'auto' ? (queue === 'postgres' ? 'postgres' : 'sqlite') : store)
  }
  if (services.has('bulk-inject'))
    add('bulk-inject', (await loader.load('bulk-inject.ini', bulkInjectSchema)).current().value.store.backend)
  return out
}
