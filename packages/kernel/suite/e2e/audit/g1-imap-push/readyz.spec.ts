import { expect, request, test } from '@playwright/test'
import { newUser, OPERATOR, signIn, url } from '../../admin-ui/support.ts'

test('AD-DASH-g1: /readyz refuses a signed-in non-operator like the other operator routes, and answers a probe', async ({
  page,
}) => {
  const user = await newUser('probe')
  await signIn(page, user.name, user.password)
  const readyz = () =>
    page.evaluate(async () => {
      const r = await fetch('/api/v1/readyz')
      return [r.status, await r.text()]
    })
  expect(await readyz()).toEqual([403, 'operator role required\n'])

  const anonymous = await request.newContext({ baseURL: url() })
  expect(await (await anonymous.get('/api/v1/readyz')).json()).toEqual({ ready: true })
  await anonymous.dispose()

  await page.context().clearCookies()
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const [status, body] = await readyz()
  expect(status).toBe(200)
  expect(Object.keys(JSON.parse(body as string))).toEqual(['live', 'ready', 'checks'])
})
