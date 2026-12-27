import type { Page } from '@playwright/test'
import {
  banner,
  composer,
  evidenceIfFails,
  expect,
  importEml,
  importMessage,
  importOwn,
  jmap,
  openMessage,
  outbound,
  rows,
  signIn,
  smimeFile,
  smtpSend,
  subjectsIn,
  test,
  trustRoot,
  type User,
  useOwnAddress,
  userOf,
} from './support.ts'
import { readFileSync } from 'node:fs'

const SECRET = 'The plan is to meet at noon'

async function setUp(page: Page, browserName: string, name: string, trust = true): Promise<User> {
  const user = userOf(name)
  await signIn(page, browserName, user, '#/settings/smime')
  await importOwn(page, name)
  if (trust) await trustRoot(page)
  return user
}

const smimeOptions = (page: Page) =>
  page.getByRole('region', { name: 'Compose' }).getByRole('group', { name: 'S/MIME' })

async function fillCompose(
  page: Page,
  own: string,
  o: { to: string; subject: string; body: string; sign?: boolean; encrypt?: boolean },
) {
  const compose = await composer(page)
  await useOwnAddress(page, own)
  await compose.locator('input[name=to]').fill(o.to)
  await compose.locator('input[name=subject]').fill(o.subject)
  await compose.getByLabel('Message').fill(o.body)
  if (o.sign) await compose.getByRole('checkbox', { name: 'Sign' }).check()
  if (o.encrypt) await compose.getByRole('checkbox', { name: 'Encrypt' }).check()
  return compose
}

const sendIt = async (page: Page, compose: ReturnType<Page['getByRole']>) => {
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Message sent' })).toBeVisible({ timeout: 30_000 })
}

test.describe('compose options', () => {
  test('WM-SMI-021: the compose pane offers Sign and Encrypt', async ({ page, browserName }) => {
    await setUp(page, browserName, 's21')
    await page.goto('/webmail/#/')
    await composer(page)
    await useOwnAddress(page, 's21@suite.test')
    const options = smimeOptions(page)
    await expect(options.getByRole('checkbox', { name: 'Sign' })).toBeEnabled()
    await expect(options.getByRole('checkbox', { name: 'Encrypt' })).toBeEnabled()
  })

  test('WM-SMI-022: Sign is disabled for an address with no certificate', async ({ page, browserName }) => {
    await setUp(page, browserName, 's22')
    await page.goto('/webmail/#/')
    const compose = await composer(page)
    const alias = 'alias-s22@suite.test'
    const aliasOption = compose.getByLabel('From').locator('option').filter({ hasText: alias })
    await compose.getByLabel('From').selectOption((await aliasOption.getAttribute('value')) as string)
    const sign = smimeOptions(page).getByRole('checkbox', { name: 'Sign' })
    await expect(sign).toBeDisabled()
    await expect(smimeOptions(page).locator('label.check').first()).toHaveAttribute(
      'title',
      `You have no certificate for ${alias}`,
    )
    await useOwnAddress(page, 's22@suite.test')
    await expect(sign).toBeEnabled()
  })

  test('WM-SMI-023: Encrypt names the recipients with no certificate, and Send refuses', async ({
    page,
    browserName,
  }) => {
    await setUp(page, browserName, 's23')
    await page.goto('/webmail/#/')
    const compose = await fillCompose(page, 's23@suite.test', {
      to: 'x@y.test',
      subject: 'Nobody can read this',
      body: 'Secret',
      encrypt: true,
    })
    await expect(compose.locator('.smime-missing')).toHaveText('No certificate for x@y.test')
    await compose.locator('input[name=to]').fill('x@y.test, z@y.test')
    await expect(compose.locator('.smime-missing')).toHaveText('No certificate for x@y.test and z@y.test')
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(
      page.locator('.toast, .pending-send, [role=alert]').filter({ hasText: 'No certificate to encrypt to' }),
    ).toBeVisible()
  })

  test('WM-SMI-026: Send with a locked key asks for the passphrase', async ({ page, browserName }) => {
    const user = await setUp(page, browserName, 's26')
    await page.reload()
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
    await page.goto('/webmail/#/')
    const compose = await fillCompose(page, 's26@suite.test', {
      to: user.username,
      subject: 'Signed while locked',
      body: 'Signed after unlocking',
      sign: true,
    })
    const dialog = page.getByRole('dialog', { name: 'Unlock your S/MIME key' })
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    const failed = page.locator('.pending-send')
    await expect(failed).toContainText("Couldn't send: Unlock your S/MIME key first")
    await failed.getByRole('button', { name: 'Open draft' }).click()
    await expect(compose).toBeVisible()
    await expect(compose.locator('input[name=subject]')).toHaveValue('Signed while locked')
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await dialog.getByLabel('Passphrase').fill('s26 passphrase')
    await dialog.getByRole('button', { name: 'Unlock' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Message sent' })).toBeVisible({ timeout: 30_000 })
    await openMessage(page, 'Signed while locked')
    await expect(banner(page)).toContainText('Signed by s26 <s26@suite.test>')
    await expect(banner(page)).toHaveClass(/good/)
  })

  test('WM-SMI-027: a contact card’s certificate is found for Encrypt, and mail leaves encrypted', async ({
    page,
    browserName,
  }) => {
    const user = await setUp(page, browserName, 's27')
    const pem = readFileSync(smimeFile('carol.cert.pem'), 'utf8')
    const der = pem.replace(/-----[A-Z ]+-----|\s/g, '')
    const [[, books]] = await jmap(user, [['AddressBook/get', {}, 'b']])
    const book = (books.list as { id: string }[])[0]?.id as string
    const [[, made]] = await jmap(user, [
      [
        'ContactCard/set',
        {
          create: {
            c: {
              addressBookIds: { [book]: true },
              name: { full: 'Carol Example' },
              emails: { e: { address: 'carol@example.net' } },
              cryptoKeys: { k: { uri: `data:application/pkix-cert;base64,${der}` } },
            },
          },
        },
        'c',
      ],
    ])
    expect((made.created as Record<string, unknown>).c, JSON.stringify(made)).toBeDefined()
    await page.goto('/webmail/#/')
    const compose = await fillCompose(page, 's27@suite.test', {
      to: 'carol@example.net',
      subject: 'To a contact certificate',
      body: 'Only the envelope may leave',
      encrypt: true,
    })
    await expect(compose.getByRole('checkbox', { name: 'Encrypt' })).toBeChecked()
    await expect(compose.locator('.smime-missing')).toHaveCount(0)
    await sendIt(page, compose)
    await expect.poll(() => outbound().find((m) => m.rcpt.includes('carol@example.net'))).toBeDefined()
    const raw = outbound().find((m) => m.rcpt.includes('carol@example.net'))?.raw ?? ''
    expect(raw).toContain('application/pkcs7-mime')
    expect(raw).not.toContain('Only the envelope may leave')
  })

  test('WM-SMI-027: without a trusted root the contact’s certificate is not used', async ({ page, browserName }) => {
    const user = await setUp(page, browserName, 's28', false)
    const pem = readFileSync(smimeFile('carol.cert.pem'), 'utf8')
    const der = pem.replace(/-----[A-Z ]+-----|\s/g, '')
    const [[, books]] = await jmap(user, [['AddressBook/get', {}, 'b']])
    const book = (books.list as { id: string }[])[0]?.id as string
    await jmap(user, [
      [
        'ContactCard/set',
        {
          create: {
            c: {
              addressBookIds: { [book]: true },
              emails: { e: { address: 'carol@example.net' } },
              cryptoKeys: { k: { uri: `data:application/pkix-cert;base64,${der}` } },
            },
          },
        },
        'c',
      ],
    ])
    await page.goto('/webmail/#/')
    const compose = await fillCompose(page, 's28@suite.test', {
      to: 'carol@example.net',
      subject: 'Untrusted contact certificate',
      body: 'x',
      encrypt: true,
    })
    await expect(compose.locator('.smime-missing')).toHaveText('No certificate for carol@example.net')
  })
})

test.describe('between two people', () => {
  test('WM-SMI-024: signed mail and WM-SMI-025: signed and encrypted mail, read by the other person', async ({
    page,
    browser,
    browserName,
  }) => {
    test.setTimeout(150_000)
    const a = await setUp(page, browserName, 's24')
    const other = await (await browser.newContext()).newPage()
    const b = await setUp(other, browserName, 's25')

    await test.step('WM-SMI-024: s25 signs a mail to s24; s24 sees the green banner and no S/MIME attachment', async () => {
      await other.goto('/webmail/#/')
      const compose = await fillCompose(other, 's25@suite.test', {
        to: a.username,
        subject: 'Signed by s25',
        body: 'Hello from s25',
        sign: true,
      })
      await sendIt(other, compose)
      await openMessage(page, 'Signed by s25')
      await expect(banner(page)).toContainText('Signed by s25 <s25@suite.test>')
      await expect(banner(page)).toHaveClass(/good/)
      await expect(page.locator('.plain-body')).toContainText('Hello from s25')
      await expect(page.locator('.message.expanded .attachments')).toHaveCount(0)
      expect(await subjectsIn(a, 'inbox')).toContain('Signed by s25')
    })

    await test.step('WM-SMI-025: s24 encrypts to s25, whose certificate came with the signed mail', async () => {
      await page.goto('/webmail/#/')
      const compose = await fillCompose(page, 's24@suite.test', {
        to: b.username,
        subject: 'Sealed for s25',
        body: SECRET,
        sign: true,
        encrypt: true,
      })
      await expect(compose.locator('.smime-missing')).toHaveCount(0)
      await sendIt(page, compose)
      // the server holds only the envelope
      const [[, found]] = await jmap(b, [['Email/query', { filter: { text: 'noon' } }, 'q']])
      expect(found.ids).toEqual([])
      await other.reload()
      await expect(other.locator('.app[data-status=ready]')).toBeAttached()
      await openMessage(other, 'Sealed for s25')
      const sealed = banner(other)
      await expect(sealed).toContainText('Encrypted')
      await sealed.getByRole('button', { name: 'Unlock to read' }).click()
      const dialog = other.getByRole('dialog', { name: 'Unlock your S/MIME key' })
      await dialog.getByLabel('Passphrase').fill('s25 passphrase')
      await dialog.getByRole('button', { name: 'Unlock' }).click()
      await expect(sealed).toContainText('Signed by s24 <s24@suite.test>')
      await expect(other.locator('.message.expanded .plain-body')).toContainText(SECRET)
      // the sender's own copy was encrypted to the sender too
      await page.goto('/webmail/#/')
      await page.locator('.sidebar').getByText('Sent', { exact: true }).first().click()
      await rows(page).filter({ hasText: 'Sealed for s25' }).click()
      await expect(banner(page)).toContainText('Encrypted')
      await expect(page.locator('.message.expanded .plain-body')).toContainText(SECRET)
    })
    await other.context().close()
  })
})

test.describe('the reader banner', () => {
  test('WM-SMI-029: a valid signature, with its details', async ({ page, browserName }) => {
    const user = await setUp(page, browserName, 's29')
    await importEml(user, 'valid.eml')
    await openMessage(page, 'Fixture valid')
    await expect(banner(page)).toContainText('Signed by carol <carol@example.net>')
    await expect(banner(page)).toHaveClass(/good/)
    await banner(page).getByRole('button', { name: 'Details' }).click()
    const details = banner(page).locator('.smime-details')
    await expect(details).toContainText('Certificate')
    await expect(details).toContainText('Issued by')
    await expect(details).toContainText('Test S/MIME Root')
    await expect(details).toContainText(/Valid\s*.+ – .+/)
    await expect(details.locator('.mono')).toHaveText(/^([0-9A-F]{2}[: ]?){32}$/i)
    await expect(details).toContainText('Signed (by its own clock)')
    await banner(page).getByRole('button', { name: 'Hide' }).click()
    await expect(details).toHaveCount(0)
  })

  test('WM-SMI-017: the signer’s certificate is collected', async ({ page, browserName }) => {
    const user = await setUp(page, browserName, 's17')
    await importEml(user, 'valid.eml')
    await openMessage(page, 'Fixture valid')
    await expect(banner(page)).toHaveClass(/good/)
    await page.goto('/webmail/#/settings/smime')
    const row = page
      .getByRole('region', { name: 'Other certificates' })
      .locator('.cert-row')
      .filter({ hasText: 'carol@example.net' })
    await expect(row).toHaveCount(1)
    await expect(row.locator('.chip')).toHaveCount(0)
  })

  test('WM-SMI-016: removing a trusted certificate turns valid signatures untrusted', async ({ page, browserName }) => {
    const user = await setUp(page, browserName, 's16')
    await importEml(user, 'valid.eml')
    await openMessage(page, 'Fixture valid')
    await expect(banner(page)).toHaveClass(/good/)
    await page.goto('/webmail/#/settings/smime')
    const trusted = page
      .getByRole('region', { name: 'Other certificates' })
      .locator('.cert-row')
      .filter({ has: page.locator('.chip', { hasText: 'Trusted' }) })
    await trusted.getByRole('button', { name: 'Remove' }).click()
    await expect(trusted).toHaveCount(0)
    await openMessage(page, 'Fixture valid')
    await expect(banner(page)).toContainText('Signed with an untrusted certificate carol <carol@example.net>')
    await expect(banner(page)).toHaveClass(/warn/)
  })

  test('WM-SMI-018: trust a certificate for one sender only', async ({ page, browserName }) => {
    const user = await setUp(page, browserName, 's18', false)
    await importEml(user, 'untrusted.eml')
    await importEml(user, 'ext-other.eml')
    await openMessage(page, 'Fixture untrusted')
    await expect(banner(page)).toContainText('Signed with an untrusted certificate ext <ext@example.net>')
    await expect(banner(page)).toHaveClass(/warn/)
    await banner(page).getByRole('button', { name: 'Details' }).click()
    await banner(page).getByRole('button', { name: 'Trust this certificate for ext@example.net' }).click()
    await expect(page.locator('.toast')).toContainText('You now trust ext for mail from ext@example.net')
    await expect(banner(page)).toContainText('Signed by ext <ext@example.net>')
    await expect(banner(page)).toHaveClass(/good/)
    await page.goto('/webmail/#/settings/smime')
    const row = page
      .getByRole('region', { name: 'Other certificates' })
      .locator('.cert-row')
      .filter({ hasText: 'ext@example.net' })
    await expect(row.locator('.chip')).toHaveText('Trusted for ext@example.net')
    // the same certificate under another sender's name stays untrusted
    await openMessage(page, 'Fixture ext other')
    await expect(banner(page)).toContainText('Signed with an untrusted certificate')
    await expect(banner(page)).toHaveClass(/warn/)
  })

  test('WM-SMI-028: the banner says it is checking while the message downloads', async ({ page, browserName }) => {
    const user = await setUp(page, browserName, 's27')
    await importEml(user, 'valid.eml')
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route('**/jmap/download/**', async (route) => {
      await gate
      await route.continue()
    })
    await page.goto('/webmail/#/')
    await rows(page).filter({ hasText: 'Fixture valid' }).click({ timeout: 30_000 })
    const waiting = page.locator('.message.expanded .smime-banner')
    await expect(waiting).toHaveText(/Checking S\/MIME…/)
    await expect(waiting).toHaveAttribute('role', 'status')
    release()
    await expect(waiting).toContainText('Signed by carol <carol@example.net>')
  })

  test('WM-SMI-030: the other verdicts, with their reasons', async ({ page, browserName }) => {
    const user = await setUp(page, browserName, 's30')
    const cases = [
      [
        'Fixture mismatch',
        'Signed by someone else carol <carol@example.net>',
        /warn/,
        'The certificate is for carol@example.net, not the sender',
      ],
      [
        'Fixture untrusted',
        'Signed with an untrusted certificate ext <ext@example.net>',
        /warn/,
        'The signer’s certificate is not trusted',
      ],
      [
        'Fixture expired',
        'Signed with an expired certificate old <old@example.net>',
        /warn/,
        'The signer’s certificate was not valid on',
      ],
      [
        'Fixture tampered',
        'Bad signature carol <carol@example.net>',
        /bad/,
        'The message was changed after it was signed',
      ],
    ] as const
    for (const [subject] of cases) await importEml(user, `${subject.replace('Fixture ', '')}.eml`)
    for (const [subject, text, tone, problem] of cases) {
      await test.step(`WM-SMI-030: ${subject}`, async () => {
        await openMessage(page, subject)
        await expect(banner(page)).toContainText(text)
        await expect(banner(page)).toHaveClass(tone)
        await banner(page).getByRole('button', { name: 'Details' }).click()
        const details = banner(page).locator('.smime-details')
        await expect(details).toContainText('Problem')
        await expect(details).toContainText(problem)
      })
    }
  })

  test('WM-SMI-031: a message encrypted to someone else', async ({ page, browserName }) => {
    const user = await setUp(page, browserName, 's31')
    await importEml(user, 'for-others.eml')
    await openMessage(page, 'Fixture for others')
    await expect(banner(page)).toContainText('Encrypted, not decrypted')
    await expect(banner(page)).toContainText('The message is not encrypted to any of your certificates')
  })

  test('WM-SMI-020: trust roots that do not load are reported when a signature is checked', async ({
    page,
    browserName,
    watch,
  }) => {
    watch.allow(/smime-roots\.pem/)
    await page.route('**/smime-roots.pem', (route) => route.fulfill({ status: 404, body: 'gone' }))
    const user = userOf('s20')
    await signIn(page, browserName, user)
    await importEml(user, 'valid.eml')
    await openMessage(page, 'Fixture valid')
    await expect(banner(page)).toContainText('The S/MIME trust roots did not load (404)')
  })
})

test.describe('the reader with a certificate of its own', () => {
  const READER = 'rdr'
  const reader = (): User => userOf(READER)
  /** The account is shared by these tests: each gets its own copy of a fixture, under its own subject. */
  const give = async (file: string): Promise<string> => (await importMessage(reader(), file, new Date(), true)).subject

  async function readerReady(page: Page, browserName: string, passphrase = 'rdr passphrase'): Promise<void> {
    await signIn(page, browserName, reader(), '#/settings/smime')
    await importOwn(page, READER, passphrase)
    await trustRoot(page)
  }

  test('WM-SMI-011: Lock makes messages reopen locked', async ({ page, browserName }) => {
    await readerReady(page, browserName)
    const for_me_eml = await give('for-me.eml')
    await openMessage(page, for_me_eml)
    await expect(page.locator('.message.expanded .plain-body')).toContainText(SECRET)
    await page.goto('/webmail/#/settings/smime')
    await page
      .getByRole('region', { name: 'Your certificates' })
      .getByRole('button', { name: 'Lock', exact: true })
      .click()
    await openMessage(page, for_me_eml)
    await expect(banner(page)).toContainText('Encrypted')
    await expect(banner(page).getByRole('button', { name: 'Unlock to read' })).toBeVisible()
    await expect(page.locator('.message.expanded .plain-body')).not.toContainText(SECRET)
  })

  test('WM-SMI-032: the unlock dialog: Cancel, a wrong passphrase, the right one', async ({ page, browserName }) => {
    await readerReady(page, browserName)
    const for_me_eml = await give('for-me.eml')
    await page.reload()
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
    await openMessage(page, for_me_eml)
    await banner(page).getByRole('button', { name: 'Unlock to read' }).click()
    const dialog = page.getByRole('dialog', { name: 'Unlock your S/MIME key' })
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(banner(page).getByRole('button', { name: 'Unlock to read' })).toBeVisible()
    await banner(page).getByRole('button', { name: 'Unlock to read' }).click()
    await dialog.getByLabel('Passphrase').fill('wrong')
    await dialog.getByRole('button', { name: 'Unlock' }).click()
    await expect(dialog.getByRole('alert')).toHaveText('Wrong passphrase')
    await dialog.getByLabel('Passphrase').fill('rdr passphrase')
    await dialog.getByRole('button', { name: 'Unlock' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('.message.expanded .plain-body')).toContainText(SECRET)
  })

  test('WM-SMI-033: decrypted attachments and an inline image', async ({ page, browserName }) => {
    await readerReady(page, browserName)
    const with_parts_eml = await give('with-parts.eml')
    await openMessage(page, with_parts_eml)
    const list = page.getByRole('list', { name: 'Attachments' })
    await expect(list).toContainText('notes.txt')
    const download = page.waitForEvent('download')
    await list.getByRole('button', { name: /notes\.txt/ }).click()
    const file = await download
    expect(file.suggestedFilename()).toBe('notes.txt')
    expect(readFileSync((await file.path()) as string, 'utf8')).toContain('Notes inside the envelope')
    const image = page.frameLocator('.message.expanded iframe').getByRole('img', { name: 'inline dot' })
    await expect(image).toBeVisible()
    expect(await image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0)
  })

  test('WM-SMI-033: opening an HTML message logs no console error', async ({ page, browserName }) => {
    test.fail(true, 'BUG w8-masked-02: every HTML message logs "Blocked script execution in about:srcdoc"')
    const logged: string[] = []
    page.on('console', (m) => {
      if (m.type() === 'error') logged.push(m.text())
    })
    await readerReady(page, browserName)
    const with_parts_eml = await give('with-parts.eml')
    await openMessage(page, with_parts_eml)
    const image = page.frameLocator('.message.expanded iframe').getByRole('img', { name: 'inline dot' })
    await expect(image).toBeVisible()
    await evidenceIfFails(page, 'w8-masked-02', async () => {
      expect(logged.filter((l) => !/401/.test(l))).toEqual([])
    })
  })

  test('WM-SMI-034: a reply to a decrypted plain-text message quotes it, and a forward carries no S/MIME part', async ({
    page,
    browserName,
  }) => {
    await readerReady(page, browserName)
    const for_me_eml = await give('for-me.eml')
    await openMessage(page, for_me_eml)
    await expect(page.locator('.message.expanded .plain-body')).toContainText(SECRET)
    const message = page.locator('.message.expanded')
    await message.getByRole('button', { name: 'Reply' }).first().click()
    const compose = page.getByRole('region', { name: 'Compose' })
    await expect(compose.getByLabel('Message')).toHaveValue(new RegExp(`> ${SECRET}`))
    await expect(compose.getByRole('checkbox', { name: 'Encrypt' })).toBeChecked()
    await expect(compose.locator('.attachments')).toHaveCount(0)
    await compose.getByRole('button', { name: 'Close' }).click()
    await page.locator('.reply-bar').getByRole('button', { name: 'Forward' }).click()
    const forward = page.getByRole('region', { name: 'Compose' })
    await expect(forward.getByLabel('Message')).toHaveValue(new RegExp(SECRET))
    await expect(forward.locator('.attachments')).toHaveCount(0)
    await expect(forward).not.toContainText('smime.p7m')
  })

  test('WM-SMI-034: a forward of a decrypted message leaves its attachments behind', async ({ page, browserName }) => {
    await readerReady(page, browserName)
    const with_parts_eml = await give('with-parts.eml')
    await openMessage(page, with_parts_eml)
    await expect(page.getByRole('list', { name: 'Attachments' })).toContainText('notes.txt')
    await page.locator('.reply-bar').getByRole('button', { name: 'Forward' }).click()
    const forward = page.getByRole('region', { name: 'Compose' })
    await expect(forward.locator('input[name=subject]')).toHaveValue(/Fwd: Fixture with parts/)
    await expect(forward.locator('.attachments')).toHaveCount(0)
    await expect(forward).not.toContainText('smime.p7m')
    await expect(forward).not.toContainText('notes.txt')
  })

  test('WM-SMI-034: a reply to a decrypted HTML-only message quotes it', async ({ page, browserName }) => {
    test.fail(true, 'BUG w8-masked-03: a reply to an encrypted HTML-only message has an empty quote')
    await readerReady(page, browserName)
    const with_parts_eml = await give('with-parts.eml')
    await openMessage(page, with_parts_eml)
    await expect(page.getByRole('list', { name: 'Attachments' })).toContainText('notes.txt')
    await page.locator('.message.expanded').getByRole('button', { name: 'Reply' }).first().click()
    const compose = page.getByRole('region', { name: 'Compose' })
    await evidenceIfFails(page, 'w8-masked-03', () =>
      expect(compose.getByLabel('Message')).toHaveValue(new RegExp(SECRET)),
    )
  })

  test('WM-SMI-035: an opaque signature shows its content; another cipher says it cannot decrypt', async ({
    page,
    browserName,
  }) => {
    await readerReady(page, browserName)
    const opaque_eml = await give('opaque.eml')
    const des3_eml = await give('des3.eml')
    await openMessage(page, opaque_eml)
    await expect(page.locator('.message.expanded .plain-body')).toContainText('Opaque content is shown')
    await expect(banner(page)).toContainText('Signed')
    await openMessage(page, des3_eml)
    await expect(banner(page)).toContainText('Encrypted, not decrypted')
    await expect(banner(page)).toContainText('The message uses a cipher this webmail cannot decrypt (only AES-CBC)')
  })

  test('WM-SMI-036: the server keeps nothing of an encrypted message to search', async ({ page, browserName }) => {
    await readerReady(page, browserName)
    const for_me_eml = await give('for-me.eml')
    const plain = `Plain control ${Math.random().toString(36).slice(2, 7)}`
    await smtpSend({ from: 'plain@sender.example', to: [reader().username], subject: plain, body: SECRET })
    await expect.poll(() => subjectsIn(reader(), 'inbox')).toContain(plain)
    const [[, hits]] = await jmap(reader(), [['Email/query', { filter: { text: 'noon' } }, 'q']])
    const [[, subjects]] = await jmap(reader(), [['Email/get', { ids: hits.ids, properties: ['subject'] }, 'g']])
    const found = (subjects.list as { subject: string }[]).map((e) => e.subject)
    expect(found).toContain(plain)
    expect(found).not.toContain(for_me_eml)
    await page.goto('/webmail/#/')
    await expect(rows(page).filter({ hasText: for_me_eml })).not.toContainText(SECRET)
    await page.getByRole('searchbox', { name: 'Search mail' }).fill('noon')
    await page.keyboard.press('Enter')
    await expect(rows(page).filter({ hasText: plain })).toHaveCount(1)
    await expect(rows(page).filter({ hasText: for_me_eml })).toHaveCount(0)
  })
})
