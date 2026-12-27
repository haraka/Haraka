import {
  delivered,
  expect,
  findMail,
  jmap,
  makeRules,
  neverDelivered,
  openFilters,
  resetFilters,
  scripts,
  scriptText,
  bobCount,
  sentOn,
  smtp,
  tag,
  test,
} from './flt-support.ts'

test.beforeEach(resetFilters)
test.afterEach(resetFilters)

const where = async (subject: string) => (await delivered(subject)).folders

test('WM-FLT-007: an unticked rule stays in the editor, writes no block and files nothing', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Off',
      enabled: false,
      conditions: [{ kind: 'subject', value: 'disabled-token' }],
      actions: [{ kind: 'move', folder: 'Archive' }],
    },
    {
      name: 'On',
      conditions: [{ kind: 'subject', value: 'enabled-token' }],
      actions: [{ kind: 'move', folder: 'Junk' }],
    },
  ])
  const text = await scriptText((await scripts())[0] as never)
  expect(text.match(/^if /gm)).toHaveLength(1)
  expect(text).toContain('# rule {"name":"Off","enabled":false')
  await page.reload()
  await expect(page.getByRole('group', { name: 'Rule 1' }).getByRole('checkbox', { name: 'On' })).not.toBeChecked()
  const off = tag('disabled-token')
  const on = tag('enabled-token')
  await smtp({ subject: off })
  await smtp({ subject: on })
  expect(await where(off)).toEqual(['INBOX'])
  expect(await where(on)).toEqual(['Junk'])
})

test('WM-FLT-008: "all" needs every condition, "any" one; a single condition is written bare', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  const conds = [
    { kind: 'subject', value: 'alpha' },
    { kind: 'subject', value: 'beta' },
  ] as const
  await makeRules(page, [
    { name: 'All', match: 'all', conditions: [...conds], actions: [{ kind: 'move', folder: 'Archive' }], stop: true },
    {
      name: 'Any',
      match: 'any',
      conditions: [
        { kind: 'subject', value: 'gamma' },
        { kind: 'subject', value: 'delta' },
      ],
      actions: [{ kind: 'move', folder: 'Junk' }],
    },
    { name: 'One', conditions: [{ kind: 'subject', value: 'omega' }], actions: [{ kind: 'move', folder: 'Trash' }] },
  ])
  const text = await scriptText((await scripts())[0] as never)
  expect(text).toMatch(/if allof \(header :contains "subject" "alpha", header :contains "subject" "beta"\)/)
  expect(text).toMatch(/if anyof \(header :contains "subject" "gamma", header :contains "subject" "delta"\)/)
  expect(text).toMatch(/if header :contains "subject" "omega" \{/)
  const cases: [string, string][] = [
    [tag('alpha only'), 'INBOX'],
    [tag('alpha and beta'), 'Archive'],
    [tag('only delta'), 'Junk'],
    [tag('gamma and delta'), 'Junk'],
    [tag('omega'), 'Trash'],
  ]
  for (const [subject] of cases) await smtp({ subject })
  for (const [subject, folder] of cases) expect(await where(subject), subject).toEqual([folder])
})

test('WM-FLT-009: From matches the sender address, with "contains" or "is"', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Exact',
      conditions: [{ kind: 'from', op: 'is', value: 'carol@example.org' }],
      actions: [{ kind: 'move', folder: 'Archive' }],
    },
    {
      name: 'Part',
      conditions: [{ kind: 'from', op: 'contains', value: 'dave@' }],
      actions: [{ kind: 'move', folder: 'Junk' }],
    },
  ])
  const cases: [string, string, string][] = [
    [tag('exact'), 'Carol Danvers <carol@example.org>', 'Archive'],
    [tag('prefixed'), 'Carol <xcarol@example.org>', 'INBOX'],
    [tag('part'), 'Dave Lister <dave@example.net>', 'Junk'],
    [tag('other'), 'Erin <erin@example.net>', 'INBOX'],
  ]
  for (const [subject, from] of cases) await smtp({ subject, from })
  for (const [subject, , folder] of cases) expect(await where(subject), subject).toEqual([folder])
})

test('WM-FLT-010: To or Cc matches either header', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'List',
      conditions: [{ kind: 'to', op: 'is', value: 'list@example.org' }],
      actions: [{ kind: 'move', folder: 'Archive' }],
    },
  ])
  const viaCc = tag('via cc')
  const viaTo = tag('via to')
  const neither = tag('neither')
  await smtp({ subject: viaCc, cc: 'Team <list@example.org>' })
  await smtp({ subject: viaTo, to: 'list@example.org', rcpt: 'alice@suite.test' })
  await smtp({ subject: neither, cc: 'someone@example.org' })
  expect(await where(viaCc)).toEqual(['Archive'])
  expect(await where(viaTo)).toEqual(['Archive'])
  expect(await where(neither)).toEqual(['INBOX'])
})

test('WM-FLT-011: Subject matches a substring, ignoring case', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Invoices',
      conditions: [{ kind: 'subject', value: 'invoice' }],
      actions: [{ kind: 'move', folder: 'Archive' }],
    },
  ])
  const hit = tag('Your INVOICE is ready')
  const miss = tag('Your receipt')
  await smtp({ subject: hit })
  await smtp({ subject: miss })
  expect(await where(hit)).toEqual(['Archive'])
  expect(await where(miss)).toEqual(['INBOX'])
})

test('WM-FLT-012: Other header matches the named header; the name is checked by the browser', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await page.getByRole('form', { name: 'Filter rules' }).getByRole('button', { name: 'Add rule' }).click()
  const row = page.getByRole('group', { name: 'Rule 1' }).locator('.condition')
  await row.getByLabel('Condition', { exact: true }).selectOption('custom')
  const header = row.getByLabel('Header name', { exact: true })
  for (const bad of ['X:invalid', 'X Space', '']) {
    await header.fill(bad)
    expect(await header.evaluate((i: HTMLInputElement) => i.validity.valid), `"${bad}"`).toBe(false)
  }
  await header.fill('X-Haraka-Karma')
  expect(await header.evaluate((i: HTMLInputElement) => i.validity.valid)).toBe(true)
  await row.getByLabel('Value', { exact: true }).fill('trusted')
  await page.getByRole('group', { name: 'Rule 1' }).getByLabel('Folder', { exact: true }).selectOption('Archive')
  await page.getByRole('button', { name: 'Save filters' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Saving: done' })).toBeVisible()
  const hit = tag('with header')
  const other = tag('other header value')
  const none = tag('no header')
  await smtp({ subject: hit, headers: { 'X-Haraka-Karma': 'very trusted' } })
  await smtp({ subject: other, headers: { 'X-Haraka-Karma': 'bad' } })
  await smtp({ subject: none })
  expect(await where(hit)).toEqual(['Archive'])
  expect(await where(other)).toEqual(['INBOX'])
  expect(await where(none)).toEqual(['INBOX'])
})

test('WM-FLT-013: Has an attachment matches mail with an attachment part only', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    { name: 'Attached', conditions: [{ kind: 'attachment' }], actions: [{ kind: 'move', folder: 'Archive' }] },
  ])
  expect(await scriptText((await scripts())[0] as never)).toMatch(/require \[[^\]]*"body"/)
  const withFile = tag('with a file')
  const plain = tag('plain')
  await smtp({ subject: withFile, attachment: 200 })
  await smtp({ subject: plain })
  expect(await where(withFile)).toEqual(['Archive'])
  expect(await where(plain)).toEqual(['INBOX'])
})

test('WM-FLT-014: Size is over / is under the number of KB', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    { name: 'Big', conditions: [{ kind: 'size', op: 'over', kb: 4 }], actions: [{ kind: 'move', folder: 'Archive' }] },
    { name: 'Small', conditions: [{ kind: 'size', op: 'under', kb: 2 }], actions: [{ kind: 'move', folder: 'Junk' }] },
  ])
  const text = await scriptText((await scripts())[0] as never)
  expect(text).toContain('size :over 4K')
  expect(text).toContain('size :under 2K')
  const big = tag('big')
  const small = tag('small')
  const middle = tag('middle')
  await smtp({ subject: big, size: 6000 })
  await smtp({ subject: small })
  await smtp({ subject: middle, size: 2600 })
  expect(await where(big)).toEqual(['Archive'])
  expect(await where(small)).toEqual(['Junk'])
  expect(await where(middle)).toEqual(['INBOX'])
})

test('WM-FLT-015: "is" needs the whole value, "contains" a part', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Is',
      conditions: [{ kind: 'subject', op: 'is', value: 'Invoice' }],
      actions: [{ kind: 'move', folder: 'Archive' }],
    },
    {
      name: 'Has',
      conditions: [{ kind: 'subject', op: 'contains', value: 'Receipt' }],
      actions: [{ kind: 'move', folder: 'Junk' }],
    },
  ])
  // the subjects must be the exact value: a tag would break "is", so each case uses its own mailbox state
  const exact = 'Invoice'
  const longer = tag('Invoice 42')
  const receipt = tag('Your Receipt no. 7')
  await smtp({ subject: exact })
  await smtp({ subject: longer })
  await smtp({ subject: receipt })
  expect(await where(longer)).toEqual(['INBOX'])
  expect(await where(receipt)).toEqual(['Junk'])
  await expect.poll(async () => (await findMail(exact))?.folders).toEqual(['Archive'])
})

test('WM-FLT-018: an empty value matches every message (no warning)', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [{ name: 'Oops', conditions: [{ kind: 'from', value: '' }], actions: [{ kind: 'discard' }] }])
  expect(await scriptText((await scripts())[0] as never)).toContain('address :contains "from" ""')
  // every mail of the account is dropped, so the proof that delivery has run is another account's mail after it
  const gone = tag('anything at all')
  await smtp({ subject: gone })
  const bob = tag('bob sentinel')
  await smtp({ subject: bob, to: 'bob@suite.test' })
  await expect.poll(async () => (await bobCount(bob)) > 0).toBe(true)
  expect(await findMail(gone)).toBeNull()
})

test('WM-FLT-019: Move to folder files the mail in the chosen folder, also a nested one; a gone folder stays an option', async ({
  page,
  browserName,
}) => {
  const parent = tag('Parent')
  const made = await jmap<{ created: Record<string, { id: string }> }>('Mailbox/set', {
    create: { p: { name: parent, parentId: null } },
  })
  const child = await jmap<{ created?: Record<string, { id: string }>; notCreated?: object }>('Mailbox/set', {
    create: { c: { name: 'Child', parentId: (made.created.p as { id: string }).id } },
  })
  expect(child.notCreated, 'the nested folder').toBeFalsy()
  await openFilters(page, browserName)
  await page.getByRole('form', { name: 'Filter rules' }).getByRole('button', { name: 'Add rule' }).click()
  const folder = page.getByRole('group', { name: 'Rule 1' }).getByLabel('Folder', { exact: true })
  await expect(folder).toContainText('Child')
  await expect(folder.getByRole('option', { name: `${parent}/Child`, exact: true })).toHaveCount(1)
  const labels = await folder.locator('option').allTextContents()
  expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b, 'en')))
  await page.reload()
  await makeRules(page, [
    {
      name: 'Nested',
      conditions: [{ kind: 'subject', value: 'nested-token' }],
      actions: [{ kind: 'move', folder: `${parent}/Child` }],
    },
  ])
  const subject = tag('nested-token')
  await smtp({ subject })
  expect(await where(subject)).toEqual(['Child'])
  await jmap('Email/set', { destroy: [(await findMail(subject))?.id] })
  await jmap('Mailbox/set', {
    destroy: [
      (child.created as Record<string, { id: string }>).c?.id,
      (made.created as Record<string, { id: string }>).p?.id,
    ],
  })
  await page.reload()
  await expect(
    page
      .getByRole('group', { name: 'Rule 1' })
      .getByLabel('Folder', { exact: true })
      .getByRole('option', { name: `${parent}/Child`, exact: true }),
  ).toHaveCount(1)
})

test('WM-FLT-020: Mark as read files the mail already read, with a move or without', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Read and file',
      conditions: [{ kind: 'subject', value: 'read-move' }],
      actions: [{ kind: 'move', folder: 'Archive' }, { kind: 'read' }],
    },
    { name: 'Read only', conditions: [{ kind: 'subject', value: 'read-only' }], actions: [{ kind: 'read' }] },
  ])
  const a = tag('read-move')
  const b = tag('read-only')
  const c = tag('unfiltered')
  await smtp({ subject: a })
  await smtp({ subject: b })
  await smtp({ subject: c })
  expect(await delivered(a)).toMatchObject({ folders: ['Archive'], keywords: ['$seen'] })
  expect(await delivered(b)).toMatchObject({ folders: ['INBOX'], keywords: ['$seen'] })
  expect((await delivered(c)).keywords).toEqual([])
})

test('WM-FLT-021: Flag flags the mail, with a move or without', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Flag and file',
      conditions: [{ kind: 'subject', value: 'flag-move' }],
      actions: [{ kind: 'move', folder: 'Archive' }, { kind: 'flag' }],
    },
    { name: 'Flag only', conditions: [{ kind: 'subject', value: 'flag-only' }], actions: [{ kind: 'flag' }] },
    {
      name: 'Both',
      conditions: [{ kind: 'subject', value: 'flag-both' }],
      actions: [{ kind: 'read' }, { kind: 'flag' }],
    },
  ])
  const a = tag('flag-move')
  const b = tag('flag-only')
  const c = tag('flag-both')
  await smtp({ subject: a })
  await smtp({ subject: b })
  await smtp({ subject: c })
  expect(await delivered(a)).toMatchObject({ folders: ['Archive'], keywords: ['$flagged'] })
  expect(await delivered(b)).toMatchObject({ folders: ['INBOX'], keywords: ['$flagged'] })
  expect((await delivered(c)).keywords.sort()).toEqual(['$flagged', '$seen'])
})

test('WM-FLT-022: Forward to with a copy sends it on and keeps it in the Inbox', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Backup',
      conditions: [{ kind: 'subject', value: 'fwd-copy' }],
      actions: [{ kind: 'redirect', address: 'backup@example.net' }],
    },
  ])
  expect(await scriptText((await scripts())[0] as never)).toContain('redirect :copy "backup@example.net"')
  const subject = tag('fwd-copy')
  await smtp({ subject })
  expect(await where(subject)).toEqual(['INBOX'])
  await expect
    .poll(async () =>
      (await sentOn()).filter((m) => m.body.includes(`Subject: ${subject}`)).map((m) => JSON.stringify(m.rcpts)),
    )
    .toEqual([expect.stringContaining('backup@example.net')])
})

test('WM-FLT-023: Forward without a copy sends it on and does not keep it', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Move out',
      conditions: [{ kind: 'subject', value: 'fwd-only' }],
      actions: [{ kind: 'redirect', address: 'elsewhere@example.net', copy: false }],
    },
  ])
  const text = await scriptText((await scripts())[0] as never)
  expect(text).toContain('redirect "elsewhere@example.net"')
  expect(text).not.toContain(':copy')
  const subject = tag('fwd-only')
  await smtp({ subject })
  await expect.poll(async () => (await sentOn()).filter((m) => m.body.includes(`Subject: ${subject}`)).length).toBe(1)
  await neverDelivered({ subject, to: 'alice@suite.test' }).catch(() => undefined)
  expect(await findMail(subject)).toBeNull()
})

test('WM-FLT-025: Delete for ever drops the mail without a trace in any folder', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    { name: 'Junk it', conditions: [{ kind: 'subject', value: 'drop-me' }], actions: [{ kind: 'discard' }] },
  ])
  expect(await scriptText((await scripts())[0] as never)).toContain('discard;')
  await neverDelivered({ subject: tag('drop-me') })
  const kept = tag('keep-me')
  await smtp({ subject: kept })
  expect(await where(kept)).toEqual(['INBOX'])
})

test('WM-FLT-027: "Stop here" ends the rules after a match; unticked, the next rule acts as well', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'First',
      conditions: [{ kind: 'subject', value: 'stop-test' }],
      actions: [{ kind: 'move', folder: 'Archive' }],
      stop: true,
    },
    {
      name: 'Second',
      conditions: [{ kind: 'subject', value: 'stop-test' }],
      actions: [{ kind: 'move', folder: 'Junk' }],
    },
    {
      name: 'Third',
      conditions: [{ kind: 'subject', value: 'pass-test' }],
      actions: [{ kind: 'move', folder: 'Archive' }],
      stop: false,
    },
    {
      name: 'Fourth',
      conditions: [{ kind: 'subject', value: 'pass-test' }],
      actions: [{ kind: 'move', folder: 'Junk' }],
    },
  ])
  const stopped = tag('stop-test')
  const passed = tag('pass-test')
  await smtp({ subject: stopped })
  await smtp({ subject: passed })
  expect(await where(stopped)).toEqual(['Archive'])
  await expect.poll(async () => (await findMail(passed))?.folders.sort()).toEqual(['Archive', 'Junk'])
})

test('WM-FLT-033: a saved rule files the next delivered message, read, in Archive; the list shows it', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Invoices',
      conditions: [
        { kind: 'subject', value: 'invoice' },
        { kind: 'custom', header: 'X-Haraka-Karma', value: 'trusted' },
      ],
      actions: [{ kind: 'move', folder: 'Archive' }, { kind: 'read' }],
    },
  ])
  const subject = tag('Invoice 42 for November')
  await smtp({ subject, headers: { 'X-Haraka-Karma': 'trusted' } })
  expect(await delivered(subject)).toMatchObject({ folders: ['Archive'], keywords: ['$seen'] })
  await page.goto('/webmail/#/')
  await page.locator('[data-role=archive] .folder-link').click()
  const row = page.locator('.row:not(.placeholder)').filter({ hasText: subject })
  await expect(row).toHaveCount(1)
  await expect(row).not.toHaveClass(/unread/)
})

test('WM-FLT-011: quotes, backslashes and an encoded-word subject are matched as typed', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Quoted',
      conditions: [{ kind: 'subject', value: 'say "hi" \\o/' }],
      actions: [{ kind: 'move', folder: 'Archive' }],
    },
    { name: 'Accent', conditions: [{ kind: 'subject', value: 'für' }], actions: [{ kind: 'move', folder: 'Junk' }] },
  ])
  const quoted = tag('please say "hi" \\o/ now')
  const accent = tag('Rechnung für Mai')
  await smtp({ subject: quoted })
  await smtp({ subject: `=?UTF-8?B?${Buffer.from(accent).toString('base64')}?=` })
  expect(await where(quoted)).toEqual(['Archive'])
  expect(await where(accent)).toEqual(['Junk'])
})

test('WM-FLT-005: the rule as "Add rule" starts it keeps every message once, in the Inbox', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await page.getByRole('form', { name: 'Filter rules' }).getByRole('button', { name: 'Add rule' }).click()
  await page.getByRole('button', { name: 'Save filters' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Saving: done' })).toBeVisible()
  const subject = tag('default rule')
  await smtp({ subject })
  await delivered(subject)
  const sentinel = tag('after the default rule')
  await smtp({ subject: sentinel })
  await delivered(sentinel)
  const found = await jmap<{ ids: string[] }>('Email/query', { filter: { subject } })
  expect(found.ids).toHaveLength(1)
  expect(await where(subject)).toEqual(['INBOX'])
})

test('WM-FLT-027: flags set by an earlier rule that does not stop stay on what a later rule files', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    { name: 'Read', conditions: [{ kind: 'subject', value: 'carry-token' }], actions: [{ kind: 'read' }], stop: false },
    {
      name: 'File',
      conditions: [{ kind: 'subject', value: 'carry-token' }],
      actions: [{ kind: 'move', folder: 'Archive' }],
    },
  ])
  const subject = tag('carry-token')
  await smtp({ subject })
  const got = await delivered(subject)
  // RFC 5232: addflag changes the flags every later fileinto uses, so the second rule files the mail already read
  expect(got).toMatchObject({ folders: ['Archive'], keywords: ['$seen'] })
})
