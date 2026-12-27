import { expect, test } from './kit.ts'
import { suiteLogin } from '../../webmail/phone.ts'
import { ALICE, useSuite } from './suite.ts'

useSuite()
test.use({ serviceWorkers: 'block' })

test('WM-PWA-008: on an iPhone, where the browser has no install button, Settings says to use Add to Home Screen', async ({
  page,
  browserName,
}, info) => {
  test.skip(info.project.name !== 'iphone', 'the text is for iPhone and iPad')
  await suiteLogin(page, browserName, ALICE, '#/settings/notifications')
  await expect(
    page.getByText('On iPhone and iPad, add this page to your Home Screen (Share → Add to Home Screen)'),
  ).toBeVisible()
})
