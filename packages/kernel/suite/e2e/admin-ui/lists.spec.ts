import { expect, test } from '@playwright/test'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { sendMail } from '../../test/admin-ui/support/smtp.ts'
import { assertWcagContrast, nav, newUser, OPERATOR, operatorApi, signIn, unique, watchErrors } from './support.ts'

test('a public mailing list links its homepage, which renders with a subscribe form', async ({ page }) => {
  const errors = watchErrors(page)
  const { directory } = await operatorApi()
  const name = `${unique('home')}@admin.test`
  await directory.createPrincipal({ kind: 'list', name, emails: [name], displayName: 'Home List' })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.getByRole('link', { name: 'Groups & lists' }).click()
  await page.getByRole('link', { name }).click()
  await page.getByRole('button', { name: 'Make it a mailing list' }).click()
  const homepage = page.getByRole('link', { name: /\/lists\/.*\/$/ })
  await expect(page.getByRole('button', { name: 'Save' })).toBeVisible()
  await expect(homepage).toHaveCount(0)
  await page.getByRole('checkbox', { name: 'Archive posts' }).check()
  await page.getByRole('combobox', { name: 'Web archive' }).selectOption('public')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(homepage).toHaveAttribute('href', new RegExp(`/lists/${name}/$`))

  await page.goto(`/lists/${name}/`)
  await expect(page.getByRole('heading', { level: 1, name: 'Home List' })).toBeVisible()
  await page.getByLabel('Your address').fill('reader@else.test')
  await page.getByRole('button', { name: 'Subscribe' }).click()
  await expect(page.getByText('a confirmation request is on its way')).toBeVisible()
  expect(errors).toEqual([])
})

test('held posts list their sender and open to read the whole message, then are decided', async ({ page }) => {
  const errors = watchErrors(page)
  const { directory, lists } = await operatorApi()
  const name = `${unique('moderated')}@admin.test`
  const list = await directory.createPrincipal({ kind: 'list', name, emails: [name], displayName: 'Moderated' })
  await lists.put(list.id, { post: 'moderated' })
  const writer = await newUser('writer')
  const post = (subject: string, line: string) =>
    sendMail({
      port: Number(process.env.ADMIN_E2E_SUBMISSION),
      from: writer.name,
      to: [name],
      auth: { username: writer.name, password: writer.password },
      data: [
        `From: =?utf-8?q?J=C3=BCrgen?= <${writer.name}>`,
        `To: ${name}`,
        ...(subject ? [`Subject: ${subject}`] : []),
        'Date: Sat, 12 Dec 2026 19:49:00 +0000',
        'Content-Type: multipart/mixed; boundary="b"',
        '',
        '--b',
        'Content-Type: text/plain; charset=utf-8',
        '',
        line,
        '--b',
        'Content-Type: text/plain; name="notes.txt"',
        'Content-Disposition: attachment; filename="notes.txt"',
        '',
        'attached',
        '--b--',
        '.',
      ].join('\r\n'),
    })
  // a post without a Subject is opened by a placeholder in its place
  await post('', 'Nothing to say.')
  await post('Read me', 'Plain <b>text</b> & more')
  await post('Second', 'Another line.')
  // delivery from the queue is asynchronous; the page reads the held posts once
  await expect.poll(async () => (await lists.list(list.id)).held.length, { timeout: 20_000 }).toBe(3)

  await signIn(page, OPERATOR.username, OPERATOR.password)
  // the navigation's badge counts the held posts, on load, after every navigation and after a decision
  const badge = nav(page).getByRole('img', { name: /held posts? to decide/ })
  await expect(badge).toHaveAccessibleName('3 held posts to decide')
  await page.getByRole('link', { name: 'Groups & lists' }).click()
  await page.getByRole('link', { name }).click()
  const table = page.getByRole('table', { name: 'Held posts' })
  await expect(table.locator('tbody tr')).toHaveCount(3)
  const row = table.getByRole('row', { name: /Read me/ })
  await expect(row).toContainText('Jürgen')
  await expect(row).toContainText(writer.name)
  await expect(table.locator('tbody tr').first()).toContainText('Second')
  await expect(table.locator('tbody tr').last()).toContainText('(no subject)')
  await row.getByRole('link', { name: 'Read me' }).click()

  const held = page.getByRole('region', { name: 'Message', exact: true })
  await expect(held).toContainText(`Jürgen <${writer.name}>`)
  await expect(held).toContainText(name)
  await expect(held).toContainText('Sat, 12 Dec 2026 19:49:00 +0000')
  await expect(held.locator('.message-body')).toHaveText('Plain <b>text</b> & more')
  await expect(held.locator('.message-body b')).toHaveCount(0)
  await expect(held.getByRole('table', { name: 'Attachments' })).toContainText('notes.txt')
  await held.getByRole('button', { name: 'Approve' }).click()
  await expect(table.locator('tbody tr')).toHaveCount(2)
  await expect(badge).toHaveAccessibleName('2 held posts to decide')
  await table
    .getByRole('row', { name: /Second/ })
    .getByRole('button', { name: 'Reject' })
    .click()
  await expect(table.locator('tbody tr')).toHaveCount(1)
  // a decision from the table stays on the page: the count is read again by itself
  await expect(badge).toHaveAccessibleName('1 held post to decide')
  await table.getByRole('link', { name: '(no subject)' }).click()
  await expect(held).toContainText('Nothing to say.')
  await held.getByRole('button', { name: 'Reject' }).click()
  await expect(page.getByText('No held posts.')).toBeVisible()
  await expect(badge).toHaveCount(0)
  expect(errors).toEqual([])
})

test('the Groups page says which lists hold posts: a red count on each row, opening its queue, and a filter to those lists', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const { directory, lists, todo } = await operatorApi()
  const heldBefore = (await todo.counts()).lists
  const writer = await newUser('poster')
  const made = async (prefix: string, posts: number) => {
    const name = `${unique(prefix)}@admin.test`
    const list = await directory.createPrincipal({ kind: 'list', name, emails: [name], displayName: `${prefix} list` })
    await lists.put(list.id, { post: 'moderated' })
    for (const n of Array.from({ length: posts }, (_, i) => i + 1))
      await sendMail({
        port: Number(process.env.ADMIN_E2E_SUBMISSION),
        from: writer.name,
        to: [name],
        auth: { username: writer.name, password: writer.password },
        data: [`From: Writer <${writer.name}>`, `To: ${name}`, `Subject: Post ${n}`, '', `Line ${n}.`, '.'].join(
          '\r\n',
        ),
      })
    return { name, id: list.id, posts }
  }
  const two = await made('announce', 2)
  const one = await made('dev', 1)
  const quiet = await made('quiet', 0)
  // delivery from the queue is asynchronous
  const heldOn = async () => new Map((await todo.counts()).heldLists.map((l) => [l.list, l.held]))
  await expect
    .poll(
      async () => {
        const counts = await heldOn()
        return counts.get(two.id) === 2 && counts.get(one.id) === 1
      },
      { timeout: 20_000 },
    )
    .toBe(true)
  // every list with held posts by now, for what the filter leaves
  const withHeld = (await heldOn()).size
  const total = heldBefore + 3

  await signIn(page, OPERATOR.username, OPERATOR.password)
  // the menu keeps the total
  await expect(nav(page).getByRole('img', { name: `${total} held posts to decide` })).toBeVisible()
  await page.getByRole('link', { name: 'Groups & lists' }).click()
  const table = page.getByRole('table', { name: 'Groups and lists' })
  const badge = (l: { id: string; posts: number }) =>
    table.getByRole('link', { name: `${l.posts} held post${l.posts === 1 ? '' : 's'} to decide` })
  await expect(badge(two)).toHaveText('2')
  await expect(badge(two)).toHaveAttribute('href', formatRoute({ view: 'groups', id: two.id, sub: 'held' }))
  await expect(badge(one)).toHaveText('1')
  await expect(table).toContainText(quiet.name)
  // the filter leaves out every group and list without held posts
  const filter = page.getByRole('button', { name: `Held: ${total}` })
  await filter.click()
  await expect(filter).toHaveAttribute('aria-pressed', 'true')
  await expect(table.getByRole('row')).toHaveCount(withHeld + 1)
  await expect(table).not.toContainText(quiet.name)
  await assertWcagContrast(page, 'groups with held posts')
  await filter.click()
  await expect(table).toContainText(quiet.name)
  // the count opens the list's moderation queue
  await badge(two).click()
  const queue = page.getByRole('table', { name: 'Held posts' })
  await expect(queue.locator('tbody tr')).toHaveCount(2)
  await expect(queue).toBeInViewport()
  expect(errors).toEqual([])
})
