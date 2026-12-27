import type { Page } from '@playwright/test'
import { fromAndSender, newGroup, putMail, test } from './shr-support.ts'
import { admin, expect, Jmap, type Json, newUser, unique } from './support.ts'

const rows = (page: Page) => page.locator('.row:not(.placeholder)')

test('WM-SHR-024: a team mailbox given to a group starts hidden, both members show it, work in it with Undo and send as it', async ({
  open,
}) => {
  const [a, b] = [await newUser('shr024a'), await newUser('shr024b')]
  const team = await newGroup('shr024team', [a, b])
  const tag = unique('')
  const address = `support${tag}@suite.test`
  const display = `Support ${tag}`
  const shared = await admin('POST', '/directory/principals', {
    kind: 'shared',
    name: address,
    emails: [address],
    displayName: display,
  })
  await admin('PUT', `/accounts/${shared.account}/shares/${team.name}`, {
    rights: { mailbox: 'lrswipkte' },
    send: 'as',
  })
  const [ja, jb] = [await Jmap.as(a), await Jmap.as(b)]
  await expect
    .poll(async () => (await jb.raw('Mailbox/get', { accountId: shared.account, ids: null }))[0] !== 'error', {
      timeout: 20_000,
    })
    .toBe(true)
  const inbox = ((await jb.call('Mailbox/get', { accountId: shared.account, ids: null })).list as Json[]).find(
    (m) => m.role === 'inbox',
  )?.id
  await putMail(jb, shared.account, inbox, 'Printer is on fire')

  for (const [who, jw] of [
    [a, ja],
    [b, jb],
  ] as const) {
    const page = await open(who)
    await test.step(`WM-SHR-024 ${who.username}`, async () => {
      const group = page.getByRole('region', { name: display })
      await expect(group).toBeVisible()
      // a group grant starts unsubscribed: the folder is picked once
      await expect(group.locator('[data-shared=Inbox]')).toHaveCount(0)
      await group.getByRole('button', { name: `Manage ${display}` }).click()
      await group.getByLabel('Show Inbox').check()
      await group.getByRole('button', { name: 'Done' }).click()
      await group.locator('[data-shared=Inbox] .folder-link').click()
      await expect(rows(page).filter({ hasText: 'Printer is on fire' })).toHaveCount(1)
      const toolbar = page.getByRole('toolbar', { name: 'Actions' })
      await expect(toolbar.getByRole('button', { name: 'Archive' })).toBeVisible()
      const unread = page.locator('.row.unread').filter({ hasText: 'Printer is on fire' })
      await expect(unread).toHaveCount(1)
      await expect(group.locator('[data-shared=Inbox] .count')).toHaveText('1')

      const undo = async () => {
        await expect(page.getByRole('status')).toContainText('Marked 1 message in Inbox read')
        await expect(unread).toHaveCount(0)
        await page.getByRole('status').getByRole('button', { name: 'Undo' }).click()
        await expect(unread).toHaveCount(1)
        await expect(group.locator('[data-shared=Inbox] .count')).toHaveText('1')
      }
      await toolbar.getByRole('button', { name: 'Mark all as read' }).click()
      await undo()
      await group.locator('[data-shared=Inbox]').click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Mark all as read', exact: true }).click()
      await undo()
      await page.keyboard.press('Shift+C')
      await undo()

      await page.goto('/webmail/#/')
      await page.keyboard.press('c')
      const compose = page.getByRole('region', { name: 'Compose' })
      await compose.getByLabel('From').selectOption({ label: `${display} <${address}> (shared)` })
      await compose.locator('input[name=to]').fill(a.username)
      await compose.getByLabel('Subject').fill(`Reply as support from ${who.username}`)
      await compose.getByRole('button', { name: 'Send', exact: true }).click()
      await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
    })
    void jw
  }
  // send as: From the team address, no Sender
  await expect.poll(() => fromAndSender(ja, 'Reply as support from')).toEqual([`${address}|`, `${address}|`])
})
