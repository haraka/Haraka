import { expect, Jmap, newUser, test, type Json, type User } from './support.ts'

test.use({ serviceWorkers: 'block' })

/** A fresh account whose Inbox holds the given messages (`html` ones are HTML-only). */
async function withMail(
  user: User,
  messages: readonly { subject: string; html?: string; seen?: boolean }[],
): Promise<Jmap> {
  const jmap = await Jmap.as(user)
  const boxes = (await jmap.call('Mailbox/get', { accountId: jmap.mail, ids: null })).list as Json[]
  const inbox = boxes.find((m) => m.role === 'inbox')?.id as string
  for (const m of messages) {
    await jmap.set('Email/set', {
      accountId: jmap.mail,
      create: {
        e: {
          mailboxIds: { [inbox]: true },
          keywords: m.seen === false ? {} : { $seen: true },
          from: [{ name: 'Sender', email: 'sender@example.org' }],
          to: [{ email: user.username }],
          subject: m.subject,
          ...(m.html === undefined
            ? { textBody: [{ partId: 't', type: 'text/plain' }], bodyValues: { t: { value: `${m.subject} body` } } }
            : { htmlBody: [{ partId: 'h', type: 'text/html' }], bodyValues: { h: { value: m.html } } }),
        },
      },
    })
  }
  return jmap
}

async function folderNames(jmap: Jmap): Promise<string[]> {
  return ((await jmap.call('Mailbox/get', { accountId: jmap.mail, ids: null })).list as Json[]).map((m) => m.name)
}

test('A2: a folder name typed in the rename box is kept when the box loses focus', async ({ page, signIn }) => {
  const user = await newUser('g4a2')
  const jmap = await Jmap.as(user)
  await jmap.set('Mailbox/set', { accountId: jmap.mail, create: { f: { name: 'Alpha' } } })
  await signIn(user)
  await page.locator('.folder-link', { hasText: 'Alpha' }).dblclick()
  const box = page.getByLabel('Folder name')
  await box.fill('Beta')
  await page.locator('.list-pane').click({ position: { x: 5, y: 200 } })
  await expect(page.locator('.folder-link', { hasText: 'Beta' })).toBeVisible()
  expect(await folderNames(jmap)).toContain('Beta')
})

test('A2: Escape still drops the new folder name', async ({ page, signIn }) => {
  const user = await newUser('g4a2e')
  const jmap = await Jmap.as(user)
  await jmap.set('Mailbox/set', { accountId: jmap.mail, create: { f: { name: 'Alpha' } } })
  await signIn(user)
  await page.locator('.folder-link', { hasText: 'Alpha' }).dblclick()
  await page.getByLabel('Folder name').fill('Gamma')
  await page.keyboard.press('Escape')
  await expect(page.locator('.folder-link', { hasText: 'Alpha' })).toBeVisible()
  await page.waitForTimeout(300)
  expect(await folderNames(jmap)).not.toContain('Gamma')
})

test('A3: a mailto link with a subject, body and cc opens compose with all of them', async ({
  page,
  signIn,
  noise,
}) => {
  noise.allow(/Blocked script execution/)
  const user = await newUser('g4a3')
  await withMail(user, [
    {
      subject: 'Links',
      html: '<p><a href="mailto:to@example.org?subject=Hello%20there&amp;body=Dear%20you&amp;cc=cc@example.org">write</a></p>',
    },
  ])
  await signIn(user)
  await page.locator('.row', { hasText: 'Links' }).click()
  await page.frameLocator('iframe').getByRole('link', { name: 'write' }).click()
  const form = page.locator('.compose')
  await expect(page.getByLabel('Subject')).toHaveValue('Hello there')
  await expect(form.getByLabel('To')).toHaveValue('to@example.org')
  await expect(form.getByLabel('Cc', { exact: true })).toHaveValue('cc@example.org')
  await expect(page.getByLabel('Message')).toHaveValue('Dear you')
})

test('A4: the Link dialog gives www.example.com its scheme', async ({ page, signIn }) => {
  const user = await newUser('g4a4')
  await signIn(user)
  await page.keyboard.press('c')
  await page.getByRole('button', { name: 'Rich text' }).click()
  const editor = page.getByRole('textbox', { name: 'Message' })
  await editor.click()
  await page.keyboard.type('docs')
  await page.keyboard.press('ControlOrMeta+A')
  await page.getByRole('toolbar', { name: 'Formatting' }).getByRole('button', { name: 'Link' }).click()
  const dialog = page.getByRole('dialog', { name: 'Link' })
  await dialog.getByRole('textbox', { name: 'Link address' }).fill('www.example.com/docs')
  await dialog.getByRole('button', { name: 'Add link' }).click()
  await expect(editor.locator('a')).toHaveAttribute('href', 'https://www.example.com/docs')
})

test('A7: the arrow keys move between the app tabs and between the list tabs', async ({ page, signIn }) => {
  await signIn(await newUser('g4a7'))
  const apps = page.getByRole('navigation', { name: 'Apps' })
  await apps.getByRole('tab', { name: 'Mail' }).focus()
  await page.keyboard.press('ArrowDown')
  await expect(apps.getByRole('tab', { name: 'Calendar' })).toBeFocused()
  await page.keyboard.press('End')
  await expect(apps.getByRole('tab').last()).toBeFocused()
  await page.keyboard.press('Home')
  await expect(apps.getByRole('tab', { name: 'Mail' })).toBeFocused()
  await expect(apps.getByRole('tab', { name: 'Calendar' })).toHaveAttribute('tabindex', '-1')

  const tabs = page.getByRole('tablist', { name: 'Show' })
  await tabs.getByRole('tab', { name: 'All', exact: true }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(tabs.getByRole('tab', { name: 'Unread' })).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(tabs.getByRole('tab', { name: 'All', exact: true })).toBeFocused()
  await expect(tabs.getByRole('tab', { name: 'Unread' })).toHaveAttribute('tabindex', '-1')
})

test('A8: Tab reaches a conversation, and Enter opens it', async ({ page, signIn }) => {
  const user = await newUser('g4a8')
  await withMail(user, [{ subject: 'First one' }, { subject: 'Second one' }])
  await signIn(user)
  await expect(page.locator('.row', { hasText: 'First one' })).toBeVisible()
  await page.getByRole('tab', { name: 'All', exact: true }).focus()
  // the tab stops after the list tabs: Actions, the reading pane switch, then the rows
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab')
    if (await page.evaluate(() => document.activeElement?.getAttribute('role') === 'option')) break
  }
  await expect(page.locator('.row:focus')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(page.locator('article.reader')).toBeVisible()
})

test('A10: a mailbox list that failed to load offers Try again', async ({ page }) => {
  const user = await newUser('g4a10')
  await withMail(user, [{ subject: 'Arrives late' }])
  let fail = true
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: [string, Json, string][] }
    if (!fail || !body.methodCalls.some(([m]) => m === 'Mailbox/get')) return route.fallback()
    await route.fulfill({
      json: { methodResponses: body.methodCalls.map(([, , id]) => ['error', { type: 'serverFail' }, id]) },
    })
  })
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByText('Your mail did not load.')).toBeVisible()
  fail = false
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.locator('.row', { hasText: 'Arrives late' })).toBeVisible()
  await expect(page.getByText('Your mail did not load.')).toHaveCount(0)
})

test('A11: the message card offers Mark as read on an unread message, Mark unread on a read one', async ({
  page,
  signIn,
}) => {
  const user = await newUser('g4a11')
  await withMail(user, [{ subject: 'Fresh arrival', seen: false }, { subject: 'Seen before' }])
  await signIn(user)
  await page.locator('.row', { hasText: 'Seen before' }).click()
  await page.locator('.message').getByRole('button', { name: 'Actions' }).click()
  await expect(page.getByRole('menuitem', { name: 'Mark unread' })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Mark unread' }).click()
  await page.locator('.message').getByRole('button', { name: 'Actions' }).click()
  await expect(page.getByRole('menuitem', { name: 'Mark read' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Mark unread' })).toHaveCount(0)
})
