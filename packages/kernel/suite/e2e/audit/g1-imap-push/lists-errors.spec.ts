import { expect, type Page, test } from '@playwright/test'
import { OPERATOR, operatorApi, signIn, unique, watchErrors } from '../../admin-ui/support.ts'

async function openSettings(page: Page, lang: string) {
  const { directory, lists } = await operatorApi()
  const name = `${unique('ml')}@admin.test`
  const list = await directory.createPrincipal({ kind: 'list', name, emails: [name], displayName: 'Errors' })
  await lists.put(list.id, {})
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/?lang=${lang}#/groups/${encodeURIComponent(list.id)}`)
  return {
    form: page.getByRole('region', {
      name: lang === 'fr-CA' ? 'Paramètres de la liste de diffusion' : 'Mailing list settings',
      exact: true,
    }),
    undo: async () => {
      await lists.remove(list.id).catch(() => undefined)
      await directory.deletePrincipal(list.id)
    },
  }
}

const REFUSALS = {
  en: {
    save: 'Save',
    size: ['Largest post (MB)', '60', 'The largest post must be from 1 KB to 50 MB.'],
    owners: ['Owners', 'not an address', 'Owners: “not” is not an email address.'],
    many: [
      'Moderators',
      Array.from({ length: 101 }, (_, i) => `a${i}@admin.test`).join(' '),
      'Moderators: up to 100 addresses.',
    ],
  },
  'fr-CA': {
    save: 'Enregistrer',
    size: [
      'Taille maximale d’un message (Mo)',
      '60',
      'La taille maximale d’un message doit être de 1\u00a0Ko à 50\u00a0Mo.',
    ],
    owners: [
      'Propriétaires',
      'pas une adresse',
      'Propriétaires\u00a0: «\u00a0pas\u00a0» n’est pas une adresse courriel.',
    ],
    many: [
      'Personnes qui modèrent',
      Array.from({ length: 101 }, (_, i) => `a${i}@admin.test`).join(' '),
      'Personnes qui modèrent\u00a0: 100 adresses au maximum.',
    ],
  },
} as const

for (const lang of ['en', 'fr-CA'] as const) {
  test(`AD-ML-006 (${lang}): a refused list setting is told in the field's words and its range, not as API text`, async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { form, undo } = await openSettings(page, lang)
    try {
      const r = REFUSALS[lang]
      for (const [label, value, sentence] of [r.size, r.owners, r.many]) {
        await form.getByLabel(label, { exact: true }).fill(value)
        await form.getByRole('button', { name: r.save }).click()
        await expect(form.getByRole('alert')).toHaveText(sentence as string)
        await expect(form.getByRole('alert')).not.toContainText(/maxSize|\(400\)|not an address:/)
        await page.reload()
      }
    } finally {
      await undo()
    }
    expect(errors.filter((e) => !/status of 400/.test(e))).toEqual([])
  })
}
