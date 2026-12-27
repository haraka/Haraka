import { readFile } from 'node:fs/promises'
import { freePort, operator, signInCookie, submit } from './http.ts'
import { ALICE, OAUTH_CALLBACK, type World } from './world.ts'

/**
 * The server is imported by a computed path so this Playwright program (DOM types) does not type-check the server
 * packages; the root `tsc` checks them with Node types.
 */
const server = '../../../test/webmail/support/suite-server.ts'
const suiteConfig = new URL('../../../../../../examples/suite/config/', import.meta.url)

interface Suite {
  readonly base: string
  stop(): Promise<void>
}

/** The real suite with the lists service, MCP (so the OAuth pages exist), a submission port to post from and a client configuration with real ports. */
export async function startAuditSuite(
  extra: Readonly<Record<string, string>> = {},
): Promise<Suite & { submission: number }> {
  const { startSuiteServer } = (await import(server)) as {
    startSuiteServer: (files: Record<string, string>) => Promise<Suite>
  }
  const submission = await freePort()
  const services = await readFile(new URL('services', suiteConfig), 'utf8')
  const suite = await startSuiteServer({
    services: `${services}mcp\nlists\n`,
    'mcp.ini': '[main]\nenabled=true\n',
    // the subscribe form's limits are per client IP and per address; every test here comes from loopback
    'lists.ini': '[limits]\nper_ip=0\nper_address=3\n',
    'smtp.ini': `[main]\nnodes=0\nearly_talker_delay=0ms\n[listener:submission]\nhost=127.0.0.1\nport=${submission}\ntls=none\nauth=required\n`,
    'autoconfig.ini': [
      '[main]',
      'host=mail.suite.test',
      'name=Suite',
      '[imap]',
      'port=993',
      '[pop3]',
      'enabled=true',
      'port=995',
      '[submission]',
      'port=465',
      '[submission_starttls]',
      'port=587',
      '[mta_sts]',
      'mode=enforce',
      'mx=mail.suite.test',
      '',
    ].join('\n'),
    ...extra,
  })
  return Object.assign(suite, { submission })
}

async function register(base: string, body: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [OAUTH_CALLBACK], application_type: 'native', ...body }),
  })
  return ((await res.json()) as { client_id: string }).client_id
}

const TEAM_LISTS = [
  { key: 'team', name: 'Team', description: 'The team list.', archiveAccess: 'public', subscription: 'open' },
  { key: 'closed', name: 'Closed list', description: 'Owners only.', archiveAccess: 'public', subscription: 'closed' },
  { key: 'hidden', name: 'Hidden list', description: '', archiveAccess: 'off', subscription: 'open' },
  {
    key: 'members',
    name: 'Members list',
    description: 'For members.',
    archiveAccess: 'members',
    subscription: 'closed',
  },
  { key: 'news', name: 'News list', description: '', archiveAccess: 'off', subscription: 'open' },
  { key: 'big', name: 'Big list', description: '', archiveAccess: 'public', subscription: 'open' },
] as const

const html = [
  'Content-Type: multipart/alternative; boundary=a',
  '',
  '--a',
  'Content-Type: text/plain',
  '',
  'Plain version, write to eve.long@example.com',
  '--a',
  'Content-Type: text/html',
  '',
  '<p><b>Rich</b> version, write to <a href="mailto:eve.long&#x40;example.com">eve.long&#x40;example.com</a></p>',
  '<img src="https://tracker.example/pixel.gif"><script>window.parent.pwned = 1</script>',
  '--a--',
]

/** One post as alice; `id` is the Message-ID without brackets. */
const post = (
  port: number,
  to: string,
  id: string,
  subject: string | null,
  body: readonly string[],
  extra: readonly string[] = [],
) =>
  submit(port, to, [
    'From: Alice <alice@suite.test>',
    `To: ${to}`,
    ...(subject === null ? [] : [`Subject: ${subject}`]),
    `Message-ID: <${id}@suite.test>`,
    ...extra,
    ...(body[0]?.startsWith('Content-Type') ? [] : ['']),
    ...body,
  ])

async function seedLists(base: string, submission: number): Promise<World['lists']> {
  const lists: Record<string, { id: string; address: string }> = {}
  for (const l of TEAM_LISTS) {
    const address = `${l.key}@suite.test`
    const made = await operator(base, 'POST', '/api/v1/directory/principals', {
      kind: 'list',
      name: address,
      emails: [address],
      displayName: l.name,
    })
    const { id } = (await made.json()) as { id: string }
    const put = await operator(base, 'PUT', `/api/v1/lists/${id}`, {
      post: 'anyone',
      archive: l.archiveAccess !== 'off',
      archiveAccess: l.archiveAccess,
      subscription: l.subscription,
      description: l.description,
      owners: ['alice@suite.test'],
    })
    if (!put.ok) throw new Error(`list ${address}: ${put.status} ${await put.text()}`)
    lists[l.key] = { id, address }
  }
  const team = (lists.team as { address: string }).address
  // alice is a member of the members-only list's archive
  await operator(base, 'PUT', `/api/v1/lists/${(lists.members as { id: string }).id}/subscribers/alice%40suite.test`, {
    status: 'active',
  })
  await post(submission, team, 'h1', 'Shiny', html, ['MIME-Version: 1.0'])
  await post(
    submission,
    team,
    'h2',
    'Long',
    ['Content-Type: text/html', '', Array.from({ length: 80 }, (_, i) => `<p>Paragraph ${i + 1}</p>`).join('')],
    ['MIME-Version: 1.0'],
  )
  await post(
    submission,
    team,
    'h3',
    'Attachments',
    [
      'Content-Type: multipart/mixed; boundary=m',
      '',
      '--m',
      'Content-Type: text/plain',
      '',
      'Just a body.',
      '--m',
      'Content-Type: text/plain; name="notes.txt"',
      'Content-Disposition: attachment; filename="notes.txt"',
      '',
      'noted',
      '--m',
      'Content-Type: application/octet-stream',
      'Content-Disposition: attachment',
      '',
      'x'.repeat(1536),
      '--m--',
    ],
    ['MIME-Version: 1.0'],
  )
  await post(submission, team, 'plans', 'Plans', [
    'We plan zebracrossing for Friday.',
    'From the whole team: write to carol.long@example.org',
  ])
  await post(
    submission,
    team,
    'plans-r1',
    'Re: Plans',
    ['Agreed.'],
    ['In-Reply-To: <plans@suite.test>', 'References: <plans@suite.test>'],
  )
  await post(
    submission,
    team,
    'plans-r2',
    'Re: Plans',
    ['Me too.'],
    ['In-Reply-To: <plans-r1@suite.test>', 'References: <plans@suite.test> <plans-r1@suite.test>'],
  )
  await post(
    submission,
    team,
    'orphan',
    'Re: Missing',
    ['A reply to something not archived.'],
    ['In-Reply-To: <gone@suite.test>'],
  )
  await post(
    submission,
    team,
    'orphan2',
    'Re: Missing',
    ['Another reply to the same missing post.'],
    ['In-Reply-To: <gone@suite.test>'],
  )
  await post(submission, team, 'nosubject', null, ['A post with no subject.'])
  await post(submission, (lists.members as { address: string }).address, 'm1', 'Members only post', ['Secret plans.'])
  const big = (lists.big as { address: string }).address
  await post(submission, big, 'b0', 'Long thread', ['Post 0.'])
  for (let i = 1; i <= 51; i++)
    await post(submission, big, `b${i}`, 'Re: Long thread', [`Post ${i}.`], [`In-Reply-To: <b${i - 1}@suite.test>`])
  return lists as World['lists']
}

async function months(base: string, address: string, cookie = ''): Promise<{ month: string; posts: number } | null> {
  const res = await fetch(`${base}/lists/${address}/archive/`, { headers: { cookie } })
  const text = await res.text()
  const m = /archive\/(\d{4}-\d{2})">[^<]*<\/a><\/td><td class="n">(\d+)</.exec(text)
  return m ? { month: m[1] as string, posts: Number(m[2]) } : null
}

async function waitForArchives(base: string, lists: World['lists']): Promise<string> {
  const wanted = { team: 9, members: 1, big: 52 } as const
  const deadline = Date.now() + 90_000
  const { cookie } = await signInCookie(base, ALICE)
  let month = ''
  for (const [key, posts] of Object.entries(wanted)) {
    for (;;) {
      const found = await months(base, lists[key as keyof typeof wanted].address, cookie)
      if (found && found.posts >= posts) {
        month = found.month
        break
      }
      if (Date.now() > deadline) throw new Error(`the archive of ${key} holds ${found?.posts ?? 0} of ${posts} posts`)
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  return month
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const suite = await startAuditSuite()
  try {
    process.env.WEBMAIL_SUITE_URL = suite.base
    const clientUri = 'https://client.example/about'
    const lists = await seedLists(suite.base, suite.submission)
    const month = await waitForArchives(suite.base, lists)
    const world: World = {
      base: suite.base,
      submission: suite.submission,
      client: await register(suite.base, { client_name: 'Assistant' }),
      clientWithUri: await register(suite.base, { client_name: 'Assistant with a page', client_uri: clientUri }),
      clientUri,
      month,
      lists,
    }
    process.env.W11_WORLD = JSON.stringify(world)
  } catch (err) {
    await suite.stop()
    throw err
  }
  return suite.stop
}
