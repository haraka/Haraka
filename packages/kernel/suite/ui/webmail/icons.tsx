import type { JSX } from 'preact'

const paths: Record<string, string> = {
  archive: 'M3 5h18v4H3zM5 9v10h14V9M10 13h4',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  flag: 'M5 21V4h11l-2 4 2 4H5',
  reply: 'M10 8L4 13l6 5M4 13h10a6 6 0 016 6',
  replyAll: 'M8 8l-5 5 5 5M13 8l-5 5 5 5M8 13h7a6 6 0 016 6',
  forward: 'M14 8l6 5-6 5M20 13H10a6 6 0 00-6 6',
  compose: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  search: 'M11 4a7 7 0 100 14 7 7 0 000-14zM16 16l5 5',
  menu: 'M4 7h16M4 12h16M4 17h16',
  back: 'M15 5l-7 7 7 7',
  close: 'M6 6l12 12M18 6L6 18',
  spam: 'M12 3l9 16H3zM12 10v4M12 17v1',
  move: 'M3 6h6l2 2h10v11H3zM12 13h6M15 10l3 3-3 3',
  mail: 'M3 6h18v12H3zM3 6l9 7 9-7',
  unread: 'M3 6h18v12H3zM3 6l9 7 9-7M19 4a2 2 0 100 4 2 2 0 000-4',
  readAll: 'M2 13l4 4 9-10M10 15l2 2 9-10',
  attach: 'M8 12l6-6a3 3 0 014 4l-8 8a5 5 0 01-7-7l7-7',
  settings: 'M12 9a3 3 0 100 6 3 3 0 000-6zM12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2',
  folder: 'M3 6h6l2 2h10v11H3z',
  inbox: 'M3 13l3-8h12l3 8v6H3zM3 13h5l1 3h6l1-3h5',
  sent: 'M3 11l18-8-8 18-2-8z',
  drafts: 'M4 20h4L19 9l-4-4L4 16z',
  junk: 'M12 3l9 16H3zM12 10v4',
  plus: 'M12 5v14M5 12h14',
  logout: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  contacts: 'M12 4a4 4 0 100 8 4 4 0 000-8zM4 20a8 8 0 0116 0',
  image: 'M4 5h16v14H4zM8 10a1 1 0 100 2 1 1 0 000-2M4 17l5-5 4 4 3-3 4 4',
  share: 'M18 5a3 3 0 100 .1M6 12a3 3 0 100 .1M18 19a3 3 0 100 .1M8.6 13.5l6.8 4M15.4 6.5l-6.8 4',
  bell: 'M6 16V11a6 6 0 0112 0v5l2 2H4zM10 20a2 2 0 004 0',
  snooze: 'M12 21a8 8 0 100-16 8 8 0 000 16zM12 9v4l3 2M5 3L2 6M19 3l3 3',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3',
  help: 'M12 21a9 9 0 100-18 9 9 0 000 18zM9.5 9.5a2.5 2.5 0 015 0c0 1.5-2.5 2-2.5 3.5M12 17v.5',
  down: 'M7 10l5 5 5-5',
  sidebar: 'M4 5h16v14H4zM9 5v14',
  more: 'M5 12h.5M11.75 12h.5M18.5 12h.5',
  pane: 'M3 5h18v14H3zM12 5v14',
  star: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v8',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 018 0v3',
  key: 'M21 2l-2 2m-7.61 7.61a5.5 5.5 0 11-7.778 7.778 5.5 5.5 0 017.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4',
  shield: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z',
  secVerified: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM9 12l2 2 4-4',
  secPartial: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM9 12h6',
  secFailed: 'M12 3l9 16H3zM12 10v4M12 17v1',
  secUnknown: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM10 10a2 2 0 013.6 1.2c0 1.3-1.6 1.5-1.6 2.8M12 16.5v.5',
  mask: 'M3 8c3-2 15-2 18 0 0 6-3 9-6 9-2 0-2-2-3-2s-1 2-3 2c-3 0-6-3-6-9zM7 11h3M14 11h3',
  files: 'M3 7h7l2 2h9v10H3zM3 11h18',
  file: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
  upload: 'M12 16V5M7 10l5-5 5 5M5 19h14',
  download: 'M12 4v11M7 10l5 5 5-5M5 19h14',
  copy: 'M9 9h11v11H9zM5 15V4h11',
  restore: 'M4 12a8 8 0 108-8M4 4v5h5',
  info: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 11v6M12 7.5v.5',
  up: 'M12 19V6M6 11l6-6 6 6',
  link: 'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1',
  done: 'M12 21a9 9 0 100-18 9 9 0 000 18zM8 12l3 3 5-6',
  appearance: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 3v18M12 8h7M12 12h9M12 16h7',
  minimize: 'M6 18h12',
  chevronUp: 'M7 14l5-5 5 5',
  expand: 'M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7',
  newfolder: 'M3 6h6l2 2h10v11H3zM12 11v6M9 14h6',
  tag: 'M3 12V4h8l10 10-8 8zM7.5 8.5h.5',
  bookmark: 'M6 3h12v18l-6-4-6 4z',
  heart: 'M12 20S4 15 4 9a4.5 4.5 0 018-2.8A4.5 4.5 0 0120 9c0 6-8 11-8 11z',
  briefcase: 'M3 8h18v12H3zM9 8V5h6v3M3 13h18',
  home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
  receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6',
  cart: 'M3 4h3l2 11h10l2-8H7M9 20h.5M17 20h.5',
  plane: 'M21 3L3 11l7 3 3 7zM10 14l11-11',
  people: 'M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM2 20a7 7 0 0114 0M16 5a3.5 3.5 0 010 7M18 20a7 7 0 00-3-5.7',
  gift: 'M4 9h16v4H4zM5 13v8h14v-8M12 9v12M12 9C9 9 8 5 10 5s2 4 2 4zM12 9c3 0 4-4 2-4s-2 4-2 4z',
}

export function Icon({ name, label }: { name: string; label?: string }): JSX.Element {
  const d = paths[name] ?? paths.folder
  if (label === undefined)
    return (
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d={d} />
      </svg>
    )
  return (
    <svg class="icon" viewBox="0 0 24 24" role="img">
      <title>{label}</title>
      <path d={d} />
    </svg>
  )
}

export const roleIcon = (role: string | null): string =>
  ({
    inbox: 'inbox',
    sent: 'sent',
    drafts: 'drafts',
    trash: 'trash',
    junk: 'junk',
    archive: 'archive',
    snoozed: 'snooze',
  })[role ?? ''] ?? 'folder'
