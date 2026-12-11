import type { AccountId, PrincipalId } from 'haraka/core'
import {
  createGroupwareService,
  createInProcessNotifier,
  createMemoryGroupwareDriver,
  createMemoryShareIndex,
  createSharingService,
  DEFAULT_GROUPWARE_DEFAULTS,
  groupwareSharingDriver,
  type SharingPrincipal,
  type SharingService,
  type StoreService,
} from 'haraka-suite/store'

/**
 * The sharing service of a setup without a directory (library mode, the conformance servers, tests): every principal
 * is the account of the same id and nothing is shared. Sessions still open their account through it.
 */
export function soloSharing(store: StoreService): SharingService {
  const notifier = createInProcessNotifier()
  const driver = createMemoryGroupwareDriver()
  const self = (id: string): SharingPrincipal => ({
    id: id as PrincipalId,
    kind: 'individual',
    name: id,
    emails: [],
    account: id as AccountId,
    tenant: null,
    disabled: false,
  })
  return createSharingService({
    store,
    groupware: createGroupwareService({
      driver,
      notifier,
      ensureAccount: (account, signal) => store.ensureAccount(account, signal),
    }),
    driver: groupwareSharingDriver({
      groupware: driver,
      index: createMemoryShareIndex(),
      defaults: DEFAULT_GROUPWARE_DEFAULTS,
    }),
    principals: {
      principal: async (id) => self(id),
      byAccount: async (account) => self(account),
      lookup: async (name) => self(name),
      groupsOf: async () => [],
      search: async () => ({ items: [], next: null }),
    },
    notifier,
    config: { enabled: false, freebusy: 'none' },
  })
}
