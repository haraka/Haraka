import { expect, Jmap, newUser, test, unique, type Json, type User } from './support.ts'

test.use({ serviceWorkers: 'block' })

const SETTINGS = '#/settings/identities'

interface Fresh {
  readonly user: User
  readonly jmap: Jmap
  /** The sign-in address's identity. */
  readonly primary: string
}

async function fresh(label: string): Promise<Fresh> {
  const user = await newUser(label)
  const jmap = await Jmap.as(user)
  const list = (await jmap.call('Identity/get', { accountId: jmap.mail, ids: null })).list as Json[]
  return { user, jmap, primary: list[0]?.id as string }
}

const patchIdentity = (f: Fresh, id: string, patch: Json): Promise<unknown> =>
  f.jmap.set('Identity/set', { accountId: f.jmap.mail, update: { [id]: patch } })

async function identity(f: Fresh, id: string): Promise<Json> {
  return (await f.jmap.call('Identity/get', { accountId: f.jmap.mail, ids: [id] })).list[0]
}

/** A second identity on the same address, so the From menu has a choice. */
async function addSecond(f: Fresh, extra: Json): Promise<string> {
  const made = await f.jmap.set('Identity/set', {
    accountId: f.jmap.mail,
    create: { second: { name: 'Second', email: f.user.username, ...extra } },
  })
  return made.second as string
}

/** The one message in `who`'s `role` folder with this subject, as the server stores it. */
async function messageIn(who: Jmap, role: 'sent' | 'inbox', subject: string): Promise<Json | undefined> {
  const boxes = (await who.call('Mailbox/get', { accountId: who.mail, ids: null })).list as Json[]
  const mailbox = boxes.find((m) => m.role === role)?.id as string
  const found = await who.call('Email/query', { accountId: who.mail, filter: { inMailbox: mailbox, subject } })
  if (found.ids.length === 0) return undefined
  return (
    await who.call('Email/get', {
      accountId: who.mail,
      ids: found.ids,
      properties: ['bcc', 'to', 'textBody', 'htmlBody', 'bodyValues'],
      fetchTextBodyValues: true,
      fetchHTMLBodyValues: true,
    })
  ).list[0]
}

async function sentWith(f: Fresh, subject: string): Promise<Json> {
  await expect
    .poll(async () => (await messageIn(f.jmap, 'sent', subject)) !== undefined, { timeout: 30_000 })
    .toBe(true)
  return (await messageIn(f.jmap, 'sent', subject)) as Json
}

const partText = (email: Json, kind: 'textBody' | 'htmlBody'): string =>
  email.bodyValues[email[kind][0].partId].value as string

async function send(page: import('@playwright/test').Page, to: string, subject: string): Promise<void> {
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=to]').fill(to)
  await compose.locator('input[name=subject]').fill(subject)
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose).toHaveCount(0)
}

test('Settings saves the Bcc, the plain signature and the rich signature of an identity', async ({ page, signIn }) => {
  const f = await fresh('h3set')
  await signIn(f.user, SETTINGS)
  const form = page.getByRole('form', { name: `Identity ${f.user.username}` })
  await form.getByLabel('Bcc on every message').fill('Archive <archive@example.com>, audit@example.com')
  await form.getByLabel('Signature (plain text)').fill('Alice\nExample Ltd')
  const rich = form.getByRole('textbox', { name: 'Signature (rich text)' })
  await rich.click()
  await form.getByRole('button', { name: 'Bold (Ctrl+B)' }).click()
  await page.keyboard.type('Alice Liddell')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByText('Saved')).toBeVisible()
  const stored = await identity(f, f.primary)
  expect(stored.bcc).toEqual([
    { name: 'Archive', email: 'archive@example.com' },
    { name: null, email: 'audit@example.com' },
  ])
  expect(stored.textSignature).toBe('Alice\nExample Ltd')
  expect(stored.htmlSignature).toMatch(/<b>Alice Liddell<\/b>/)

  await page.reload()
  await expect(form.getByLabel('Bcc on every message')).toHaveValue('Archive <archive@example.com>, audit@example.com')
  await expect(rich).toContainText('Alice Liddell')
  await expect(rich.locator('b')).toHaveText('Alice Liddell')

  // emptied: both go back to nothing
  await form.getByLabel('Bcc on every message').fill('')
  await rich.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByText('Saved')).toBeVisible()
  const cleared = await identity(f, f.primary)
  expect(cleared.bcc).toBeNull()
  expect(cleared.htmlSignature).toBe('')
})

test('Settings refuses a Bcc that is not an address and sends nothing', async ({ page, signIn }) => {
  const f = await fresh('h3bad')
  await signIn(f.user, SETTINGS)
  const form = page.getByRole('form', { name: `Identity ${f.user.username}` })
  let saved = 0
  page.on('request', (r) => {
    if (r.method() === 'POST' && (r.postData() ?? '').includes('Identity/set')) saved++
  })
  await form.getByLabel('Bcc on every message').fill('nobody, ok@example.com, x@')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form).toContainText('Not an email address: nobody and x@')
  expect(saved).toBe(0)
  expect((await identity(f, f.primary)).bcc).toBeNull()
})

test('Settings shows the Bcc and the signature labels in French', async ({ page, signIn }) => {
  const f = await fresh('h3fr')
  await signIn(f.user, '?lang=fr-CA#/settings/identities')
  const form = page.getByRole('form', { name: `Identité ${f.user.username}` })
  await expect(form.getByLabel('Cci sur chaque message')).toBeVisible()
  await expect(form.getByLabel('Signature (texte brut)')).toBeVisible()
  await expect(form.getByRole('textbox', { name: 'Signature (texte enrichi)' })).toBeVisible()
  await form.getByLabel('Cci sur chaque message').fill('nobody')
  await form.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(form).toContainText('Adresse courriel non valide\u00a0: nobody')
})

test('A plain message from an identity with a Bcc carries the Bcc and the plain signature', async ({
  page,
  signIn,
}) => {
  const f = await fresh('h3plain')
  const copy = await newUser('h3copy')
  const to = await newUser('h3to')
  await patchIdentity(f, f.primary, {
    bcc: [{ name: null, email: copy.username }],
    textSignature: 'Plain sig',
    htmlSignature: '<p>Rich sig</p>',
  })
  await signIn(f.user)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.getByLabel('Bcc')).toHaveValue(copy.username)
  await expect(compose.getByLabel('Message')).toHaveValue('\n\n-- \nPlain sig')
  const subject = unique('plain')
  await compose.getByLabel('Message').fill(`Hello\n\n-- \nPlain sig`)
  await send(page, to.username, subject)
  const sent = await sentWith(f, subject)
  expect(sent.bcc).toEqual([{ name: null, email: copy.username }])
  expect(partText(sent, 'textBody')).toBe('Hello\n\n-- \nPlain sig')
  const theirs = await Jmap.as(copy)
  await expect
    .poll(async () => (await messageIn(theirs, 'inbox', subject)) !== undefined, { timeout: 30_000 })
    .toBe(true)
})

test('The Bcc of the identity can be removed from the message', async ({ page, signIn }) => {
  const f = await fresh('h3rm')
  const copy = await newUser('h3rmcopy')
  const to = await newUser('h3rmto')
  await patchIdentity(f, f.primary, { bcc: [{ name: null, email: copy.username }] })
  await signIn(f.user)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.getByLabel('Bcc').fill('')
  const subject = unique('nobcc')
  await send(page, to.username, subject)
  const sent = await sentWith(f, subject)
  expect(sent.bcc ?? []).toEqual([])
})

test('Rich text carries the HTML signature and its text form; plain text keeps the plain one', async ({
  page,
  signIn,
}) => {
  const f = await fresh('h3rich')
  const to = await newUser('h3richto')
  await patchIdentity(f, f.primary, { textSignature: 'Plain sig', htmlSignature: '<p>Rich <b>sig</b></p>' })
  await signIn(f.user)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.getByRole('button', { name: 'Rich text' }).click()
  const body = compose.getByRole('textbox', { name: 'Message' })
  await expect(body.locator('b')).toHaveText('sig')
  await expect(body).toContainText('Rich sig')
  await expect(body).not.toContainText('Plain sig')
  await body.focus()
  await body.evaluate((el) => {
    const range = document.createRange()
    range.setStart(el, 0)
    range.collapse(true)
    getSelection()?.removeAllRanges()
    getSelection()?.addRange(range)
  })
  await page.keyboard.type('Hi there')
  const subject = unique('rich')
  await send(page, to.username, subject)
  const sent = await sentWith(f, subject)
  expect(partText(sent, 'htmlBody')).toMatch(/Hi there[\s\S]*<p>Rich <b>sig<\/b><\/p>/)
  expect(partText(sent, 'textBody')).toMatch(/Hi there[\s\S]*Rich sig/)
  expect(partText(sent, 'textBody')).not.toContain('Plain sig')
})

test('An identity with no HTML signature uses its plain one in rich text', async ({ page, signIn }) => {
  const f = await fresh('h3rplain')
  await patchIdentity(f, f.primary, { textSignature: 'Only plain' })
  await signIn(f.user)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.getByRole('button', { name: 'Rich text' }).click()
  await expect(compose.getByRole('textbox', { name: 'Message' })).toContainText('Only plain')
})

test('A signature with a script or a remote image never reaches the editor, the page or the message', async ({
  page,
  signIn,
}) => {
  const f = await fresh('h3evil')
  const to = await newUser('h3evilto')
  const remote: string[] = []
  await page.route(/t\.example/, async (route) => {
    remote.push(route.request().url())
    await route.abort()
  })
  await patchIdentity(f, f.primary, {
    htmlSignature:
      '<p onclick="x()">Safe words</p><script>window.pwned=1</script><img src="https://t.example/p.gif">' +
      '<div style="background:url(https://t.example/b.png)">box</div><iframe src="https://t.example/f"></iframe>',
  })
  await signIn(f.user, SETTINGS)
  const form = page.getByRole('form', { name: `Identity ${f.user.username}` })
  const editor = form.getByRole('textbox', { name: 'Signature (rich text)' })
  await expect(editor).toContainText('Safe words')
  expect(await editor.innerHTML()).not.toMatch(/script|onclick|t\.example|<img|<iframe/)
  await page.goto('/webmail/#/')
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.getByRole('button', { name: 'Rich text' }).click()
  await expect(compose.getByRole('textbox', { name: 'Message' })).toContainText('Safe words')
  const subject = unique('evil')
  await send(page, to.username, subject)
  const html = partText(await sentWith(f, subject), 'htmlBody')
  expect(html).toContain('Safe words')
  expect(html).not.toMatch(/script|onclick|t\.example|<img|<iframe|url\(/i)
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined()
  expect(remote).toEqual([])
})

test('Choosing another From swaps the Bcc and the signature', async ({ page, signIn }) => {
  const f = await fresh('h3swap')
  await patchIdentity(f, f.primary, {
    bcc: [{ name: null, email: 'first-copy@example.com' }],
    textSignature: 'First sig',
  })
  const second = await addSecond(f, {
    bcc: [{ name: null, email: 'second-copy@example.com' }],
    textSignature: 'Second sig',
  })
  await signIn(f.user)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  const from = compose.getByLabel('From')
  await from.selectOption({ value: f.primary })
  await expect(compose.getByLabel('Bcc')).toHaveValue('first-copy@example.com')
  await expect(compose.getByLabel('Message')).toHaveValue('\n\n-- \nFirst sig')
  await from.selectOption({ value: second })
  await expect(compose.getByLabel('Bcc')).toHaveValue('second-copy@example.com')
  await expect(compose.getByLabel('Message')).toHaveValue('\n\n-- \nSecond sig')
})

test('Closing a new message that only has the identity Bcc leaves no draft', async ({ page, signIn }) => {
  const f = await fresh('h3close')
  await patchIdentity(f, f.primary, { bcc: [{ name: null, email: 'copy@example.com' }], textSignature: 'Sig' })
  await signIn(f.user)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.getByLabel('Bcc')).toHaveValue('copy@example.com')
  await compose.getByRole('button', { name: 'Close' }).click()
  await expect(compose).toHaveCount(0)
  await page.waitForTimeout(500)
  const boxes = (await f.jmap.call('Mailbox/get', { accountId: f.jmap.mail, ids: null })).list as Json[]
  const drafts = boxes.find((m) => m.role === 'drafts')?.id as string
  expect((await f.jmap.call('Email/query', { accountId: f.jmap.mail, filter: { inMailbox: drafts } })).ids).toEqual([])
})
