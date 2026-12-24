import assert from 'node:assert/strict'
import { afterEach, before, describe, it } from 'node:test'
import { loadCatalogs, namespaces, setLocale } from 'haraka/i18n'
import { actionLabel, confirmText, doneText, groupLabel, groupName } from '../../src/admin-ui/bulk.ts'
import {
  actionLabel as shapingLabel,
  addedText,
  allowanceText,
  clearedText,
  limitsText,
  overrideScope,
  type ShapingOverride,
  warmupText,
} from '../../src/admin-ui/outbound.ts'
import { removedText } from '../../src/admin-ui/queue.ts'
import { jobText, usageRows } from '../../src/admin-ui/storage.ts'
import '../../ui/admin-ui/catalogs.ts'

before(async () => {
  assert.deepEqual(
    await loadCatalogs(
      'fr-CA',
      namespaces().map((n) => n.name),
    ),
    [],
  )
})
afterEach(() => setLocale('en'))

const NB = '\u00a0'
const fr = () => setLocale('fr-CA')

describe('bulk queue sentences', () => {
  it('asks the question in one sentence per language, with the group kind agreeing with its article', () => {
    assert.equal(confirmText('bounce', 'campaign', 'promo', 1234), 'Bounce 1,234 items of campaign promo?')
    fr()
    assert.equal(
      confirmText('bounce', 'campaign', 'promo', 1234),
      `Retourner 1${NB}234 éléments de la campagne promo à l’expéditeur avec un message de non-livraison?`,
    )
    assert.equal(confirmText('retry', 'domain', 'x.test', 1), 'Réessayer maintenant 1 élément du domaine x.test?')
    assert.equal(confirmText('retry', 'site', 'google', 0), 'Réessayer maintenant 0 élément du site MX google?')
    assert.equal(
      confirmText('retry', 'pool', 'bulk', 2),
      'Réessayer maintenant 2 éléments du groupe d’adresses de sortie bulk?',
    )
    assert.equal(confirmText('suspend', 'tenant', 't1', 5), 'Suspendre le locataire t1 (5 en file d’attente)?')
    assert.equal(confirmText('resume', 'campaign', 'promo', 1), 'Reprendre la campagne promo (1 en file d’attente)?')
  })

  it('puts the failure category after the items, and the destination of a move last', () => {
    fr()
    assert.equal(
      confirmText('bounce', 'campaign', 'promo', 3, undefined, 'invalid_recipient'),
      'Retourner jusqu’à 3 éléments de la campagne promo en échec pour la catégorie invalid_recipient à l’expéditeur avec un message de non-livraison?',
    )
    assert.equal(
      confirmText('rebind', 'pool', 'bulk', 1, 'warm'),
      `Déplacer 1 élément du groupe d’adresses de sortie bulk vers le groupe «${NB}warm${NB}»?`,
    )
    assert.equal(
      confirmText('rebind', 'pool', 'bulk', 2, null),
      'Déplacer 2 éléments du groupe d’adresses de sortie bulk vers le groupe choisi par défaut?',
    )
    assert.equal(
      confirmText('rebind', 'pool', 'bulk', 2),
      'Déplacer 2 éléments du groupe d’adresses de sortie bulk vers un autre groupe?',
    )
  })

  it('counts the items an action changed in the singular for 0 and 1 and the plural from 2', () => {
    assert.equal(doneText('suspend', 1, 'promo'), 'Suspend: 1 item of promo')
    assert.equal(doneText('suspend', 2, 'promo'), 'Suspend: 2 items of promo')
    fr()
    assert.equal(doneText('suspend', 0, 'promo'), `Suspendre${NB}: 0 élément de «${NB}promo${NB}»`)
    assert.equal(doneText('suspend', 1, 'promo'), `Suspendre${NB}: 1 élément de «${NB}promo${NB}»`)
    assert.equal(doneText('retry', 2, 'promo'), `Réessayer maintenant${NB}: 2 éléments de «${NB}promo${NB}»`)
  })

  it('names a group kind and the missing group in the language on screen', () => {
    assert.equal(groupLabel('pool'), 'Egress pool')
    assert.equal(groupName('campaign', null), '(no campaign)')
    assert.equal(actionLabel('rebind'), 'Move')
    fr()
    assert.equal(groupLabel('pool'), 'Groupe d’adresses de sortie')
    assert.equal(groupName('campaign', null), '(aucune campagne)')
    assert.equal(groupName('campaign', 'promo'), 'promo')
    assert.equal(actionLabel('rebind'), 'Déplacer')
  })
})

describe('shaping text', () => {
  const override = (over: Partial<ShapingOverride>): ShapingOverride => ({
    id: 'o1',
    rule: 'admin',
    action: 'throttle',
    source: 'ip1',
    site: 'google',
    set: {},
    reason: '',
    createdAt: 0,
    expiresAt: Date.UTC(2026, 10, 29, 16, 45),
    triggers: 1,
    ...over,
  })

  it('names what an override covers and what was done with it', () => {
    assert.equal(overrideScope(override({ source: null })), 'every source → google')
    assert.equal(addedText(override({})), 'Throttle path: ip1 → google until 2026-11-29 16:45 UTC')
    assert.equal(clearedText(override({ action: 'suspend_site' })), 'Cleared suspend site for ip1 → google')
    fr()
    assert.equal(overrideScope(override({ site: null })), 'ip1 → tous les sites')
    assert.equal(overrideScope(override({ source: null })), 'toutes les sources → google')
    assert.equal(addedText(override({})), `Limiter le trajet${NB}: ip1 → google jusqu’au 2026-11-29 16 h 45 UTC`)
    assert.equal(
      clearedText(override({ action: 'suspend_source' })),
      'Quarantaine de la source retirée pour ip1 → google',
    )
    assert.equal(shapingLabel('suspend_site'), 'Suspendre le site')
  })

  it('writes the warm-up schedule and the allowance with grouped numbers', () => {
    const stage = { day: 3, lastDay: 30, perHour: 500, perDay: 5000 }
    assert.equal(warmupText(stage), 'Day 3 of 30: 500/h, 5,000/day')
    assert.equal(warmupText({ ...stage, perHour: null }), 'Day 3 of 30: 5,000/day')
    assert.equal(warmupText({ ...stage, perDay: null }), 'Day 3 of 30: 500/h')
    assert.equal(warmupText({ ...stage, perHour: null, perDay: null }), 'Day 3 of 30: no cap')
    assert.equal(warmupText({ ...stage, day: 358, lastDay: 3650 }), 'Day 358 of 3650: 500/h, 5,000/day')
    assert.equal(warmupText(null), 'Done')
    const source = { warmup: stage, allowance: { hour: 1, day: 120 }, sent: { hour: 0, day: 0 } }
    assert.equal(allowanceText(source), '120 left of 5,000 today')
    assert.equal(allowanceText({ ...source, warmup: null }), 'No cap')
    fr()
    assert.equal(warmupText(stage), `Jour 3 sur 30${NB}: 500/h, 5${NB}000/j`)
    assert.equal(warmupText({ ...stage, perHour: null, perDay: null }), `Jour 3 sur 30${NB}: aucun plafond`)
    assert.equal(warmupText(null), 'Terminé')
    assert.equal(allowanceText(source), `Reste 120 sur 5${NB}000 aujourd’hui`)
    assert.equal(allowanceText({ ...source, warmup: null }), 'Aucun plafond')
  })

  it('labels the limits it knows and leaves another key as the server wrote it', () => {
    const set = { maxConnections: 2, maxMessageRate: '10/min', maxFuture: 1 }
    assert.equal(limitsText(set), 'connections 2, message rate 10/min, maxFuture 1')
    assert.equal(limitsText({ toString: 1 }), 'toString 1')
    fr()
    assert.equal(limitsText(set), 'connexions 2, débit de messages 10/min, maxFuture 1')
    assert.equal(limitsText({}), '—')
  })
})

describe('queue and storage text', () => {
  it('says whether a queue item is gone or waits for its delivery attempt', () => {
    assert.equal(removedText('removed'), 'Deleted the queue item')
    fr()
    assert.equal(removedText('removed'), 'Élément de la file d’attente supprimé')
    assert.match(removedText('pending'), /^Suppression en attente\u00a0: /)
  })

  it('counts messages and items in the singular for 0 and 1, and groups the numbers', () => {
    const usage = {
      used: 1.5 * 1024 ** 3,
      limit: 5 * 1024 ** 3,
      mail: { bytes: 300 * 1024 ** 2, messages: 12_000 },
      files: { bytes: 1.2 * 1024 ** 3, nodes: 340 },
      maxNodes: 1_000_000,
    }
    fr()
    assert.deepEqual(usageRows(usage), [
      { label: 'Utilisé', value: `1,5${NB}Go sur 5${NB}Go` },
      { label: 'Courriel', value: `300${NB}Mo, 12${NB}000 messages` },
      { label: 'Fichiers', value: `1,2${NB}Go, 340 éléments sur 1${NB}000${NB}000` },
    ])
    const one = {
      ...usage,
      limit: null,
      maxNodes: null,
      mail: { bytes: 0, messages: 0 },
      files: { bytes: 0, nodes: 1 },
    }
    assert.deepEqual(usageRows(one), [
      { label: 'Utilisé', value: `1,5${NB}Go (sans limite)` },
      { label: 'Courriel', value: `0${NB}o, 0 message` },
      { label: 'Fichiers', value: `0${NB}o, 1 élément` },
    ])
  })

  it('writes when a job ran or failed in the words of the language', () => {
    const now = Date.UTC(2026, 11, 21, 12)
    const hours = (h: number) => now - h * 3_600_000
    const failing = { lastRunAt: hours(1), lastOkAt: hours(25), lastError: 'blob store unreachable', intervalMs: 1 }
    fr()
    assert.equal(jobText({ ...failing, lastError: null }, now), 'Dernière exécution il y a 1 h')
    assert.equal(jobText(failing, now), `Échec il y a 1 h${NB}: blob store unreachable (dernière réussite il y a 1 j)`)
    assert.equal(
      jobText({ ...failing, lastOkAt: null }, now),
      `Échec il y a 1 h${NB}: blob store unreachable (aucune réussite à ce jour)`,
    )
    assert.equal(jobText({ ...failing, intervalMs: 0 }, now), 'Tâche désactivée')
    assert.equal(jobText({ ...failing, lastRunAt: null }, now), 'Aucune exécution pour l’instant')
  })
})
