import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CALENDAR_SHORTCUTS, CONTACTS_SHORTCUTS, FILES_SHORTCUTS, KeyMap, SHORTCUTS } from '../../src/webmail/keys.ts'

test('single keys, prefixes, fields and modifiers', () => {
  const k = new KeyMap()
  assert.equal(k.command({ key: 'j' }), 'next')
  assert.equal(k.command({ key: '#' }), 'delete')
  assert.equal(k.command({ key: 'U' }), 'markUnread')
  assert.equal(k.command({ key: 'C' }), 'markAllRead')
  assert.equal(k.command({ key: 'l' }), 'label')
  assert.equal(k.command({ key: 'l' }, 'files'), null, 'the label picker is a mail command')
  assert.equal(k.command({ key: 'q' }), null)
  assert.equal(k.command({ key: 'g' }), null)
  assert.equal(k.command({ key: 'i' }), 'goInbox')
  assert.equal(k.command({ key: 'g' }), null)
  assert.equal(k.command({ key: 'q' }), null)
  assert.equal(k.command({ key: 'j' }), 'next')
  assert.equal(k.command({ key: '*' }), null)
  assert.equal(k.command({ key: 'a' }), 'selectAll')
  assert.equal(k.command({ key: '*' }), null)
  assert.equal(k.command({ key: 'n' }), null)
  assert.equal(k.command({ key: 'j', inField: true }), null)
  assert.equal(k.command({ key: 'Escape', inField: true }), 'back')
  assert.equal(k.command({ key: 'Enter', ctrlKey: true, inField: true }), 'send')
  assert.equal(k.command({ key: 'Enter', metaKey: true }), 'send')
  assert.equal(k.command({ key: 'r', metaKey: true }), null)
  assert.equal(k.command({ key: 'ArrowDown', shiftKey: true }), 'extendDown')
  assert.equal(k.command({ key: 'ArrowUp', shiftKey: true }), 'extendUp')
  assert.equal(k.command({ key: 'ArrowUp', shiftKey: true }, 'calendar'), null)
  assert.ok(SHORTCUTS.some(([, c]) => c === 'help'))
})

test('calendar and contacts keys; g works everywhere', () => {
  const k = new KeyMap()
  assert.equal(k.command({ key: 't' }, 'calendar'), 'today')
  assert.equal(k.command({ key: 'ArrowRight' }, 'calendar'), 'nextPeriod')
  assert.equal(k.command({ key: '3' }, 'calendar'), 'monthView')
  assert.equal(k.command({ key: 'c' }, 'calendar'), 'newEvent')
  assert.equal(k.command({ key: '*' }, 'calendar'), null)
  assert.equal(k.command({ key: 'a' }, 'calendar'), 'agendaView')
  assert.equal(k.command({ key: 'g' }, 'calendar'), null)
  assert.equal(k.command({ key: 'c' }, 'calendar'), 'goCalendar')
  assert.equal(k.command({ key: 'g' }, 'contacts'), null)
  assert.equal(k.command({ key: 'p' }, 'contacts'), 'goContacts')
  assert.equal(k.command({ key: 'c' }, 'contacts'), 'newContact')
  assert.equal(k.command({ key: 'Enter', ctrlKey: true }, 'contacts'), null)
  assert.ok(CALENDAR_SHORTCUTS.length > 0 && CONTACTS_SHORTCUTS.length > 0)
})

test('files mode: j k x o u r m # / c d i s z map to commands', () => {
  const k = new KeyMap()
  const files = (key: string) => k.command({ key }, 'files')
  assert.deepEqual(
    [
      'j',
      'k',
      'ArrowDown',
      'ArrowUp',
      'x',
      'o',
      'Enter',
      'u',
      'r',
      'F2',
      'm',
      '#',
      'Delete',
      '/',
      'c',
      'd',
      'i',
      's',
      'z',
      '?',
    ].map(files),
    [
      'next',
      'prev',
      'next',
      'prev',
      'select',
      'open',
      'open',
      'up',
      'rename',
      'rename',
      'move',
      'delete',
      'delete',
      'search',
      'newFolder',
      'download',
      'details',
      'share',
      'undo',
      'help',
    ],
  )
  assert.equal(files('Escape'), 'back')
  assert.equal(files('e'), null)
  assert.equal(files('q'), null)
})

test('Shift+C is copy in files mode and markAllRead in mail mode; Shift+U uploads and Shift+R restores', () => {
  const k = new KeyMap()
  assert.equal(k.command({ key: 'C', shiftKey: true }, 'files'), 'copy')
  assert.equal(k.command({ key: 'C', shiftKey: true }, 'mail'), 'markAllRead')
  assert.equal(k.command({ key: 'U', shiftKey: true }, 'files'), 'upload')
  assert.equal(k.command({ key: 'R', shiftKey: true }, 'files'), 'restore')
  assert.equal(k.command({ key: 'ArrowDown', shiftKey: true }, 'files'), 'extendDown')
  assert.equal(k.command({ key: 'ArrowUp', shiftKey: true }, 'files'), 'extendUp')
})

test('g f goes to Files in every mode; g t is goTrash; * a selects all in Files', () => {
  const k = new KeyMap()
  for (const mode of ['mail', 'calendar', 'contacts', 'files'] as const) {
    assert.equal(k.command({ key: 'g' }, mode), null)
    assert.equal(k.command({ key: 'f' }, mode), 'goFiles')
  }
  assert.equal(k.command({ key: 'g' }, 'files'), null)
  assert.equal(k.command({ key: 't' }, 'files'), 'goTrash')
  assert.equal(k.command({ key: '*' }, 'files'), null)
  assert.equal(k.command({ key: 'a' }, 'files'), 'selectAll')
})

test('Ctrl/Cmd+A selects all in files mode only, and not inside a field', () => {
  const k = new KeyMap()
  assert.equal(k.command({ key: 'a', ctrlKey: true }, 'files'), 'selectAll')
  assert.equal(k.command({ key: 'a', metaKey: true }, 'files'), 'selectAll')
  assert.equal(k.command({ key: 'a', ctrlKey: true, inField: true }, 'files'), null)
  assert.equal(k.command({ key: 'a', ctrlKey: true }, 'mail'), null)
  assert.equal(k.command({ key: 'a', ctrlKey: true, altKey: true }, 'files'), null)
})

test('the files shortcut table names every files command once', () => {
  const commands = FILES_SHORTCUTS.map(([, c]) => c)
  assert.equal(new Set(commands).size, commands.length)
  for (const c of [
    'next',
    'open',
    'up',
    'rename',
    'move',
    'copy',
    'newFolder',
    'upload',
    'share',
    'delete',
    'restore',
    'undo',
    'search',
    'help',
  ])
    assert.ok(commands.includes(c as never), c)
})

test('the help tables list the aliases the keymap answers to', () => {
  const keyOf = (name: string): string => (name === 'esc' ? 'Escape' : name === 'enter' ? 'Enter' : name)
  const tables = [
    ['mail', SHORTCUTS],
    ['calendar', CALENDAR_SHORTCUTS],
    ['contacts', CONTACTS_SHORTCUTS],
  ] as const
  for (const [mode, table] of tables) {
    const k = new KeyMap()
    for (const [groups, command] of table)
      for (const alternative of groups.flat().filter((a) => !a.includes('>') && !a.includes('+') && a.length > 0))
        if (!/[↑↓←→]/.test(alternative))
          assert.equal(k.command({ key: keyOf(alternative) }, mode), command, `${mode}: ${alternative}`)
  }
  const keysOf = (table: typeof SHORTCUTS, command: string) =>
    table.filter(([, c]) => c === command).flatMap(([g]) => g.flat())
  assert.deepEqual(keysOf(SHORTCUTS, 'archive'), ['e', 'y'])
  assert.deepEqual(keysOf(CALENDAR_SHORTCUTS, 'back'), ['esc'])
  assert.deepEqual(keysOf(CONTACTS_SHORTCUTS, 'back'), ['esc'])
})

test('Ctrl+K and Cmd+K open the command palette on every screen and from a text field; other modifiers do not', () => {
  const k = new KeyMap()
  for (const mode of ['mail', 'calendar', 'contacts', 'files'] as const) {
    assert.equal(k.command({ key: 'k', ctrlKey: true }, mode), 'palette', mode)
    assert.equal(k.command({ key: 'K', metaKey: true, inField: true }, mode), 'palette', mode)
  }
  assert.equal(k.command({ key: 'k', ctrlKey: true, altKey: true }), null)
  assert.equal(k.command({ key: 'k', ctrlKey: true, shiftKey: true }), null)
  assert.equal(k.command({ key: 'k' }), 'prev')
  assert.ok(SHORTCUTS.some(([groups, c]) => c === 'palette' && groups.flat().includes('ctrl+K')))
})
