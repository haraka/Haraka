import { fitsPhone } from '../../webmail/phone.ts'
import {
  delivered,
  evidence,
  expect,
  makeRules,
  openFilters,
  resetFilters,
  rulesForm,
  ruleCard,
  scripts,
  smtp,
  tag,
  test,
  watch,
} from './flt-support.ts'

test.use({ serviceWorkers: 'block' })
test.beforeEach(resetFilters)
test.afterEach(resetFilters)

test('WM-FLT-033: on a phone, a rule made in the editor files the next message; WM-FLT-049: the editor with every kind of row fits the screen', async ({
  page,
  browserName,
}, info) => {
  const seen = watch(page)
  await openFilters(page, browserName)
  await makeRules(page, [
    {
      name: 'Phone rule',
      match: 'any',
      conditions: [
        { kind: 'subject', value: 'phone-token' },
        { kind: 'custom', header: 'X-Phone-Header', value: 'a fairly long value for the header' },
        { kind: 'size', op: 'over', kb: 500 },
        { kind: 'attachment' },
      ],
      actions: [
        { kind: 'move', folder: 'Archive' },
        { kind: 'read' },
        { kind: 'redirect', address: 'a.very.long.forwarding.address@backup.example.net', copy: true },
      ],
    },
  ])
  expect(await scripts()).toHaveLength(1)
  const rule = ruleCard(page, 1)
  await fitsPhone(page, info, 'filters-all-rows', [
    rule.getByLabel('Match', { exact: true }),
    rule.getByLabel('Condition', { exact: true }).first(),
    rule.getByLabel('Header name', { exact: true }),
    rule.getByLabel('Size in KB', { exact: true }),
    rule.getByLabel('Forward address', { exact: true }),
    rule.getByRole('button', { name: 'Move up' }),
    rulesForm(page).getByRole('button', { name: 'Save filters' }),
  ])
  const subject = tag('phone-token')
  await smtp({ subject })
  expect(await delivered(subject)).toMatchObject({ folders: ['Archive'], keywords: ['$seen'] })
  expect(seen.errors).toEqual([])
  expect(seen.failed).toEqual([])
})

test('WM-FLT-049: the × buttons that remove a condition or an action are big enough to tap on a phone', async ({
  page,
  browserName,
}, info) => {
  test.fail(
    true,
    'BUG w6-filters-02: the Remove condition and Remove action × buttons are 34 px wide, under the 44 px tap size',
  )
  await openFilters(page, browserName)
  await rulesForm(page).getByRole('button', { name: 'Add rule' }).click()
  const rule = ruleCard(page, 1)
  await evidence(page, 'w6-filters-02')
  await fitsPhone(page, info, 'filters-remove-buttons', [
    rule.getByRole('button', { name: 'Remove condition' }),
    rule.getByRole('button', { name: 'Remove action' }),
  ])
})
