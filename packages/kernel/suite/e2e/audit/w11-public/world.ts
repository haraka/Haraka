/** What global-setup.ts built, for the specs: read from W11_WORLD. */
export interface World {
  readonly base: string
  readonly submission: number
  /** The OAuth clients registered once for the run (loopback callback). */
  readonly client: string
  readonly clientWithUri: string
  readonly clientUri: string
  /** `YYYY-MM` of the posts in the lists' archives. */
  readonly month: string
  readonly lists: Readonly<
    Record<'team' | 'closed' | 'hidden' | 'members' | 'big' | 'news', { id: string; address: string }>
  >
}

export const world = (): World => JSON.parse(process.env.W11_WORLD as string) as World

export const OAUTH_CALLBACK = 'http://127.0.0.1:33418/callback'
export const OPERATOR = { username: 'admin@suite.test', password: 'admin-dev-password' }
export const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
export const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }
