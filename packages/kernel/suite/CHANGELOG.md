# haraka-suite

## 4.0.0-alpha.33

### Patch Changes

- 845a848: fix(sieve): keep filed mail out of Snoozed
- 0b041a8: feat(webmail): appearance settings
- 45fd8fa: feat(webmail): sender authentication badge
- 61e79c1: feat(jmap): snooze mail until a time
- 1c8976b: feat(admin-ui): domain page tabs
- 2fda29c: feat(webmail): command palette and quota meter
- 730a206: fix(webmail): address suggestions race
- 0ee979d: feat(webmail): docked composer
- 264724a: feat(webmail): calmer phone reader
- 7c443b4: feat(webmail): snooze
- 7f1efd3: feat(webmail): labels
- haraka@4.0.0-alpha.33

## 4.0.0-alpha.32

### Patch Changes

- 1a05ee1: fix(deps): @haraka/config 2.3.0
- 6d9d49c: fix: escape admin route paths; drop dead points
- 5c938e9: refactor: PackageExtension
- 70e0010: fix(dmarc): domain delete removes its reports
- 6d80a16: docs: JSDoc for the plugin objects reference
- Updated dependencies [8945893]
- Updated dependencies [4818f8f]
- Updated dependencies [9f64012]
- Updated dependencies [1a05ee1]
- Updated dependencies [6d9d49c]
- Updated dependencies [3d0db2f]
- Updated dependencies [5c938e9]
- Updated dependencies [7ba37a6]
- Updated dependencies [5312040]
- Updated dependencies [6d80a16]
- Updated dependencies [2296291]
- Updated dependencies [70cfb38]
- Updated dependencies [8b61345]
  - haraka@4.0.0-alpha.32
  - @haraka/smtp@4.0.0-alpha.8
  - @haraka/sieve@4.0.0-alpha.10

## 4.0.0-alpha.31

### Patch Changes

- eb7165c: feat(admin-ui): DMARC reports page and switch
- 819b0d6: fix(onboard): DNS check asks each source
- e38dfd9: fix(onboard): order certs once DNS has the names
- 8ce5921: fix(auth): token expires_in, remember
- affd577: fix(deps): @haraka/config 2.2.1
- 87559f7: feat(dmarc): read aggregate DMARC reports
- 7a4aa56: fix(onboard): DNS check no longer flaps
- 165bb64: feat(dmarc): alerts about DMARC reports
- Updated dependencies [819b0d6]
- Updated dependencies [87559f7]
- Updated dependencies [affd577]
- Updated dependencies [ce48b38]
  - haraka@4.0.0-alpha.31

## 4.0.0-alpha.30

### Patch Changes

- c2ea5fa: fix(imap): simpler header surrogate
- 3a69ae0: fix(jmap): queue IDN recipients as A-labels
- c14e0a1: fix(idn): accept every form of a domain
- 15c59eb: fix(login): focus Email before paint, not autofocus
- 380dac4: fix(jmap): language reads skip the request limit
- ca0237e: fix(compose): new message takes focus before paint
- 1a3ab52: fix(webmail): delegate search starts at 2 letters
- 9fdb793: fix(idn): match IDN addresses in every spelling
- 925aad8: feat(imap,pop3): serve RFC 6858 surrogates, POP3 UTF8
- 925aad8: fix(auth): A-label authserv-id in trusted ids
- 181bade: fix(onboard): keep DKIM key times in keys.json
- 380dac4: fix(files): rename field takes typing at once
- Updated dependencies [3a69ae0]
- Updated dependencies [c2ea5fa]
- Updated dependencies [925aad8]
- Updated dependencies [181bade]
- Updated dependencies [925aad8]
- Updated dependencies [925aad8]
- Updated dependencies [925aad8]
- Updated dependencies [3854bb9]
- Updated dependencies [3a69ae0]
- Updated dependencies [fd1f05b]
- Updated dependencies [8b9008e]
- Updated dependencies [9fdb793]
- Updated dependencies [9ec6bec]
- Updated dependencies [3a69ae0]
- Updated dependencies [b6bd68d]
- Updated dependencies [925aad8]
  - haraka@4.0.0-alpha.30
  - @haraka/smtp@4.0.0-alpha.7
  - @haraka/sieve@4.0.0-alpha.9

## 4.0.0-alpha.29

### Patch Changes

- 1c279d7: feat(webmail): passkey button on the sign-in form
- d2bc267: fix(webmail): share search starts at 2 letters
- 9545ab3: feat(webmail): identity Bcc and HTML signature
- 1c279d7: feat(webmail): say the theme stays on the device
- 1c279d7: feat(auth): passkey button on the OAuth sign-in
- 1c279d7: fix(webmail): rename the Save filters button
- d2bc267: feat(webmail): new-version toast with Reload
- d2bc267: feat(webmail): turn push notifications off
- 1c279d7: feat(webmail): hint when no admin UI link
- haraka@4.0.0-alpha.29

## 4.0.0-alpha.28

### Patch Changes

- 9368757: fix(webmail): filter, vacation, S/MIME checks
- 0008c41: feat(admin-ui): domain kind, release, download
- 9368757: fix(webmail): rename, link dialog, load retry
- 270f2e0: fix(webmail): row icons reachable on touch
- 9368757: fix(webmail): mailto links keep subject, body, cc
- 270f2e0: fix(webmail): search Delete follows folders
- 9626422: fix(admin): show import errors in the Import card
- 9626422: fix(admin): say when the server cannot be reached
- 9626422: fix(admin): Dashboard Refresh reloads every card
- 1a21170: fix(webmail): no Share for a trashed folder
- 1a21170: fix(files): shareWith is {} when not shared
- 1a0152d: fix(imap): sessions follow a seen mode change
- 881c441: fix(webmail): cleared dates submit in WebKit
- 1a0152d: fix(masked): push changes from other processes
- 9368757: fix(webmail): quota count, upload retry, label
- 881c441: fix(webmail): repeat end date follows Starts
- 32ccbac: fix(webmail): hold Save while a photo uploads
- 582684d: fix(webmail): booking and calendar follow-ups
- 1a0152d: fix(admin-ui): egress sent counts are approximate
- 9626422: refactor(admin): drop unused dnsHost and refresh
- 1a0152d: fix(admin-ui): list setting errors in plain words
- 1a0152d: fix(lists): held posts count apart from requests
- 9626422: fix(admin): name the pool in the bulk move prompt
- 9368757: fix(webmail): contacts Back, Escape, long press
- 9626422: feat(admin): change a domain's tenant on its page
- 9368757: fix(webmail): Tab and arrow keys in list and tabs
- 9626422: fix(admin): show queue items being delivered
- 270f2e0: fix(webmail): prune selection after a reload
- Updated dependencies [0008c41]
- Updated dependencies [1a0152d]
  - haraka@4.0.0-alpha.28

## 4.0.0-alpha.27

### Patch Changes

- 0670a03: fix(webmail): drag events across calendar days
- 0670a03: fix(webmail): repeat weekday follows Starts
- b9666cd: fix(webmail): sync push subscription on load
- b9666cd: fix(jmap): push masked address changes
- b9666cd: fix(webmail): quote HTML-only encrypted mail
- b9666cd: fix(lists): cap archive thread list indent
- 748d740: fix(webmail): open compose from any screen
- 80b9c69: fix(webmail): no push notice for no new mail
- ac153f1: fix(webmail): keep Done in reach in Share dialog
- b9666cd: fix(webmail): keep S/MIME Remove button width
- 748d740: fix(webmail): sharing and delegation bugs
- 0670a03: fix(webmail): bad calendar date falls to today
- 0670a03: fix(webmail): close phone drawer on calendar pick
- db93e36: fix(webmail): shell keys, focus and selection
- 0670a03: fix(webmail): shared event alerts, day link
- 748d740: fix(webmail): contact editor and avatar bugs
- c77d5d6: fix(admin): skip link, health, catch-all, wizard
- 0670a03: fix(webmail): localise event dialog save errors
- 8696f2d: fix(webmail): shared files New, search, Trash
- 30a602e: fix(lists): hold every post of a login or member
- 0670a03: fix(webmail): view-only dialog on shared events
- 0670a03: fix(webmail): move alert box off the toolbar
- c068523: fix(webmail): invitation, booking and limit fixes
- 0670a03: fix(webmail): keep popover focus on reload
- 30a602e: fix(jmap): apply a changed read/unread mode
- b9666cd: fix(lists): title archive error pages by heading
- 03e6db2: fix(webmail): reader, vacation and settings bugs
- 30a602e: fix(admin): show list form errors by their card
- Updated dependencies [b9666cd]
- Updated dependencies [c77d5d6]
  - haraka@4.0.0-alpha.27

## 4.0.0-alpha.26

### Patch Changes

- 8c83c1c: chore(i18n): review the fr-CA admin accounts, directory, my account, connected apps, sharing and bans
- 7c6e522: fix(webmail): S/MIME errors in the app language
- 6036a30: feat(webmail): localize filters and S/MIME
- a10c3ef: feat(auth): language default per domain
- 52d0b56: feat(webmail): French mail list and reader
- 6f83b46: feat(i18n): push notices in French (MC-5)
- dce5f70: fix(webmail): sort names by app language
- 9db760a: feat(i18n): fr-CA list and password notices
- 672feb4: feat(webmail): calendar questions in-app
- e4a16af: fix(mail): encode generated mail for any text
- d8848a9: chore(i18n): review the fr-CA calendar, booking and settings
- 45bb061: feat(i18n): translate the webmail Files app
- dce5f70: fix(ui): fit French text on narrow screens
- 0e436f3: feat(jmap): default language in the session
- ca8b17f: feat(i18n): contacts and booking pages in fr-CA
- a9e9106: feat(i18n): onboard advice as codes and params
- d195fde: feat(webmail): localize settings and sharing
- 5c8f510: fix(webmail): show S/MIME errors as written
- ecbe436: feat(webmail): localize shell, sign-in, uploads
- dce5f70: fix(webmail): localize the start failure text
- 87ec24d: chore(i18n): review the fr-CA files, sharing and grants
- 78226cd: feat(booking): fr-CA pages, mail and ICS
- d2ba62e: feat(i18n): fr-CA domains, DNS and certificates
- 6992020: chore(i18n): review the fr-CA domains, DNS, publish, certificates and blocklists text
- 2d39b55: feat(i18n): fr-CA admin operations screens
- 66d559e: feat(webmail): localize the calendar in fr-CA
- ef1d117: feat(i18n): fr-CA retention, suppression, lists
- 82b205a: feat(webmail): localize compose and sent text
- c739476: feat(admin-ui): localize the shell, add fr-CA
- b05f505: chore(i18n): review the fr-CA retention, suppression, list admin, public pages and notices
- ba4658e: feat(i18n): language setting and webmail runtime
- 4db707b: feat(i18n): fr-CA iMIP subjects, Sieve defaults
- 8b91691: chore(i18n): review the fr-CA webmail shell and mail
- f89ffa1: chore(i18n): review the fr-CA webmail compose, filters, masked addresses, S/MIME and contacts
- 3541325: feat(lists): localize list pages and archive
- d912b0e: chore(i18n): review the fr-CA admin shell and operations
- 6cb70c3: feat(i18n): OAuth and Apple profile in French
- 0884bac: feat(i18n): accounts and access in fr-CA
- Updated dependencies [6cb70c3]
- Updated dependencies [2b79774]
- Updated dependencies [dce5f70]
- Updated dependencies [ba4658e]
- Updated dependencies [a10c3ef]
- Updated dependencies [e4a16af]
- Updated dependencies [e4a16af]
- Updated dependencies [4db707b]
  - haraka@4.0.0-alpha.26
  - @haraka/sieve@4.0.0-alpha.8

## 4.0.0-alpha.25

### Patch Changes

- 028c910: fix(webmail): open a conversation at its first new message
- 47b772b: fix(webmail): mark mail read that arrives in an open thread
- 9dd303d: fix(backup): restore past a plugin that is not installed
- 2b64c39: feat(backup): S3 instance-role credentials
- 0286641: feat: built-in backup and restore
- 19deb07: feat(webmail): show unread mail in the app switcher
- Updated dependencies [9dd303d]
- Updated dependencies [2b64c39]
- Updated dependencies [0286641]
  - haraka@4.0.0-alpha.25

## 4.0.0-alpha.24

### Patch Changes

- b4db3b5: fix(webmail): finish a push verification the page missed
- f1a97ba: feat(webmail): unread count on the app icon
- ba5e389: fix(webmail): show a notice for the push verification
- 909f076: feat(jmap): log push verification outcomes
- 196397d: fix(webmail): keep a push subscription awaiting its verification
- haraka@4.0.0-alpha.24

## 4.0.0-alpha.23

### Patch Changes

- ceb28b1: fix(dav): keep Finder clutter out of the file tree
- f87bbd3: feat: push calendar alerts to locked phones
- 2a0bee7: fix(dav): serve scratch entries as a stream
- ce5fb01: feat(webmail): undo send as a toast
- c05694a: fix(webmail): reliable swipe navigation on phones
- 91a5ef5: feat(auth): keep me signed in
- Updated dependencies [87c02b3]
  - haraka@4.0.0-alpha.23

## 4.0.0-alpha.22

### Patch Changes

- 9034f2c: feat(webmail): add the Files view
- 31a476b: fix(store): migrate SQLite stores at boot
- 8e6d084: feat(files): add the files store and view
- 964fc19: feat(admin): files in the admin UI and MCP
- 69fb942: feat(auth): app-password scope files
- b2d876c: fix(webmail): show the mail quota meter
- 1239a22: feat(store): scheduled GC, file quota pool
- 6b27e4c: feat(files): sqlite files tables, schema 5
- f9ee8b1: feat(dav): serve files over WebDAV
- 043c99f: feat(webmail): join links in calendar events
- aa6029c: fix(jmap): see a mailbox shared after a file share
- 5551187: feat(auth): per-domain files switch
- 7e55fee: feat(jmap): offer FileNode files
- ad35bec: fix(store): GC move race, held overwrites
- 4dee098: feat(files): add the file store contract
- Updated dependencies [4dee098]
- Updated dependencies [4a0a7fd]
- Updated dependencies [2cdfd1e]
- Updated dependencies [5551187]
  - haraka@4.0.0-alpha.22

## 4.0.0-alpha.21

### Patch Changes

- ccf7ed7: fix: refresh folder counts on reconnect
- 3ea2402: feat(mcp): choose how much history to share
- haraka@4.0.0-alpha.21

## 4.0.0-alpha.20

### Patch Changes

- 198d20a: feat: video calls on calendar events
- 198d20a: feat: domain switch for video calls
- 6e0a13f: feat: booking page addresses per mail domain
- 198d20a: feat: video option on calendar_create_event
- 6e0a13f: fix: booking address index on Postgres
- Updated dependencies [198d20a]
- Updated dependencies [6e0a13f]
  - haraka@4.0.0-alpha.20

## 4.0.0-alpha.19

### Patch Changes

- 2e7c460: feat(webmail): join video call from calendar
- 2e7c460: fix(booking): use the request host for links
- haraka@4.0.0-alpha.19

## 4.0.0-alpha.18

### Patch Changes

- b24b59b: feat(booking): video calls in booking pages
- d4e1df6: feat(webmail): offer video calls on booking pages
- 12e1326: feat(admin-ui): count video-call pages
- 4f3d8ec: feat(booking): video call provider seam
- Updated dependencies [4f3d8ec]
  - haraka@4.0.0-alpha.18

## 4.0.0-alpha.17

### Patch Changes

- 9363210: fix: turn a listener off with an empty value
- 6f60924: fix: quiet two boot messages
- e6046fd: fix: DKIM-sign JMAP submissions and MDNs
- 9ca0eb9: fix: keep admin.token in data/
- Updated dependencies [1557cba]
- Updated dependencies [9363210]
- Updated dependencies [6f60924]
- Updated dependencies [e6046fd]
- Updated dependencies [74b0604]
- Updated dependencies [9ca0eb9]
  - haraka@4.0.0-alpha.17

## 4.0.0-alpha.16

### Patch Changes

- 803b053: feat: add a resolver seam to publicFetch
- 7cf9c83: feat: add the MaskedEmail JMAP extension
- 50d7f2f: feat(admin-ui): dashboard banner of to-dos
- c3eef10: fix(admin-ui): table action cells stay cells
- bb1f9c9: feat: booking pages in webmail Settings
- ff2fc73: fix: booking pages show a name, never the address
- 92f45d8: feat: add masked addresses to the webmail
- 70c0664: feat: public booking pages and BookingPage JMAP
- c52df84: feat: MCP tools for booking pages
- e721264: feat: booking page slots from hours and free/busy
- 544c234: feat(webmail): swipe right to open the folders
- 281c358: feat: deliver to masked addresses
- 57be7ac: feat: show masked addresses in the admin UI
- 58f0f9c: fix(quickstart): leave no config on invalid ports
- e32fbc4: fix(webmail): look for a new service worker on resume
- f854f5f: fix: null in a BookingPage patch sets the default
- 7fec83b: feat(webmail): rate-limit the image proxy
- fb8b30e: feat(webmail): remote image setting and proxy
- 50d7f2f: feat(admin-ui): link held posts from list rows
- a3187b2: feat(webmail): one-row toolbar on phones
- 6179c08: fix: strip our A-R from writes into shared mail
- 7fec83b: fix: own Authentication-Results on every message
- 44a6583: fix(webmail): open the message of a tapped notice
- 90ce100: fix(webmail): no stale notice for an empty push
- 44a6583: fix(webmail): merge push bursts into one notice
- a0e136d: fix: keep forged own A-R as Original-A-R
- 50d7f2f: fix(admin-ui): held posts as cards on phones
- 6dd72d6: feat(webmail): range select, long-press select
- 7eec229: feat: domain switch for booking pages
- 4342d15: feat: add haraka masked and its admin API
- 90ce100: fix(jmap): move EmailDelivery only for Inbox mail
- 6bf2b19: feat: add masked_email MCP tools
- afb5a3d: feat: run body filters on JMAP submissions
- c91fe5c: fix: MCP set errors name the invalid properties
- c3eef10: fix(admin-ui): align the subscribe form
- 6a7f0e2: fix(webmail): one push notice per Inbox email
- Updated dependencies [eca0bab]
- Updated dependencies [b7d0d40]
- Updated dependencies [803b053]
- Updated dependencies [281c358]
- Updated dependencies [b7d0d40]
- Updated dependencies [95e166f]
- Updated dependencies [7fec83b]
- Updated dependencies [d1baa9a]
- Updated dependencies [a0e136d]
- Updated dependencies [9e5d1fc]
- Updated dependencies [965e6a2]
- Updated dependencies [ab4d9fa]
- Updated dependencies [7eec229]
- Updated dependencies [a43d7de]
- Updated dependencies [4342d15]
- Updated dependencies [9cb0682]
- Updated dependencies [afb5a3d]
- Updated dependencies [9cb0682]
- Updated dependencies [9cb0682]
  - haraka@4.0.0-alpha.16
  - @haraka/smtp@4.0.0-alpha.6
  - @haraka/sieve@4.0.0-alpha.7

## 4.0.0-alpha.15

### Patch Changes

- 40b1c0c: fix(lists): trust only an aligned From to post
- 6e487ec: fix(ban): slow sprayers, soft-lock unknown names
- f8cc603: fix(dav,jmap): cap invitees of own events only
- 349d20e: fix(dav): invite attendees now SERVER-scheduled
- 73e3ce8: fix(dav,jmap): cap invitee growth, not answers
- 6c33798: perf(dav): keep open views in the shared Lru
- b3299e9: feat(jmap): expose Participant scheduleStatus
- f4f154d: fix(auth): gate own credential changes centrally
- 1a42773: fix(jmap): budget Blob/upload across all calls
- bfd8428: fix(ban): lock accounts per source, not globally
- 91e4f69: fix(groupware): count each VALARM per instance
- 831c906: fix(kv): never evict bans, locks or revocations
- 61cefd9: fix(groupware): group ORG lines in linear time
- fb9a0d0: fix(dav): resend FORCE-SEND on known params only
- 8331bf3: perf(imap): decode a BINARY part once per FETCH
- beb913f: fix(jmap): count invitees of the written iCal
- 7225478: fix(jmap): do not count the owner as invitee
- 4a8efbb: fix(auth): hide locks, cap sprayers per minute
- 484d695: fix(auth): unused OAuth clients evictable, per /24
- 9e25e66: feat(admin-ui): to-do to change the generated password
- dc049f7: fix(store): keep every version under legal hold
- 44f24c2: fix(auth): keep sessions and OAuth tokens, bounded
- 92ee6c1: fix(store): hold overwritten groupware objects
- 043ac67: feat(auth): [ldap] cache_size, default 20000
- d557d9f: fix(jmap): count the organizer by address only
- 0e263f6: perf(webmail): keep S/MIME results in the Lru
- 2a5d685: fix(store): keep held versions by etag swap
- fd7cee8: perf(groupware): read free-busy once per event
- 2b0d6de: fix(quickstart): refuse a dir holding a config
- 46da113: fix(groupware): refuse non-ASCII zone names
- 8c463d4: fix(groupware): build event zones once
- 96c985d: feat(auth): hint under every failed web sign-in
- 2d8b686: feat(onboard): check own IPs on DNS blocklists
- f4f4b2b: fix(groupware): budget VTIMEZONEs per object
- ae840d3: fix(lists): trust auth results of the front MTA
- 4809600: fix(auth): page LDAP search with the server
- 7f3ef95: fix(jmap): record SCHEDULE-STATUS of invitations
- 4156f88: fix(dav): slide the iMIP hour in the shared KV
- 61b53d5: perf(auth): LRU LDAP cache, gate hydration
- fe74bc6: fix(auth): re-auth to change own creds as admin
- 5b9fd65: feat(auth): share the persistent KV by default
- 4ff0d4b: fix(quickstart): place the config once complete
- e8d18fb: fix(queue): persist a deferred admin change
- d437c82: fix(core): refuse plugin scopes SMTP never runs
- 994aa4c: fix(groupware): cache zone formats by lower case
- a95b58e: fix(auth): end LDAP walks explicitly, bound waits
- 8d8b910: perf(store): keep read blobs in the shared Lru
- d3df41a: fix(jmap): budget Blob/upload per request
- 5794ad0: fix(auth): run each LDAP walk on its own connection
- 70aa396: perf(groupware): share series sub-components
- a70348f: fix(mcp): own credentials need a real sign-in
- 845cbfe: perf(search): keep FTS5 files in the shared Lru
- f3c3b88: fix(build): build from a symlinked checkout
- 38a383d: fix(jmap): cap event participants at 100
- 4d4053a: feat(fbl): take a list VERP address as proof
- 01ec14b: fix(groupware): build only in-window alarms
- 51c531a: fix(groupware): pair vCard places in linear time
- 3ce5450: fix(groupware): reuse series zones per override
- ceb3d2e: fix(dav): cap event attendees, iMIP per hour
- a08869e: fix(dav): cancel only invitations that went out
- 0f62e16: fix(store): record held removals by the winner
- d0d4fea: perf(groupware): copy only patched override parts
- c152358: fix(quickstart): name offset ports everywhere
- 9e25e66: fix(admin-ui): DNS is not checked before a check
- f7575dd: feat(webmail): mark all read in shared folders
- 9112068: perf(webmail): bound zone formatters with the Lru
- 38aa687: fix(jmap): count invitees across overrides
- af999cd: fix(auth): re-auth to change passkeys or TOTP
- Updated dependencies [40b1c0c]
- Updated dependencies [19e7220]
- Updated dependencies [4a8efbb]
- Updated dependencies [e3daa3e]
- Updated dependencies [e95d3e6]
- Updated dependencies [16337d0]
- Updated dependencies [c445dc4]
- Updated dependencies [bfd8428]
- Updated dependencies [12f4429]
- Updated dependencies [831c906]
- Updated dependencies [7bb1f82]
- Updated dependencies [d1bf8a2]
- Updated dependencies [66ffa3e]
- Updated dependencies [8b5c214]
- Updated dependencies [a95b58e]
- Updated dependencies [6f0dbc8]
- Updated dependencies [38cc23f]
- Updated dependencies [2a5e025]
- Updated dependencies [6e487ec]
- Updated dependencies [85dd4b2]
- Updated dependencies [d78f91b]
- Updated dependencies [e8d18fb]
- Updated dependencies [2cd49ce]
- Updated dependencies [d437c82]
- Updated dependencies [5e8c363]
- Updated dependencies [94804c3]
- Updated dependencies [2a46ce7]
- Updated dependencies [c445dc4]
- Updated dependencies [f8b44cc]
- Updated dependencies [1b3821f]
- Updated dependencies [94804c3]
- Updated dependencies [13f8de1]
- Updated dependencies [4d4053a]
- Updated dependencies [38cc23f]
- Updated dependencies [2a5e025]
- Updated dependencies [3aa18aa]
- Updated dependencies [94804c3]
  - haraka@4.0.0-alpha.15
  - @haraka/message-index@4.0.0-alpha.5
  - @haraka/sieve@4.0.0-alpha.6

## 4.0.0-alpha.14

### Patch Changes

- b7d6155: fix(jmap): one Web Push per endpoint
- 4ae2e8c: fix(webmail): one push notice per mail burst
- 3b0fcab: fix(webmail): show toasts in shared accounts
- a33ca0c: fix(webmail): one push subscription per device
- d3e079f: feat(webmail): mark a whole folder read
- Updated dependencies [3181299]
- Updated dependencies [21ed79a]
- Updated dependencies [9bfad19]
  - haraka@4.0.0-alpha.14

## 4.0.0-alpha.13

### Patch Changes

- 156cd42: perf(webmail): reload only the changed account
- 626c51c: fix: configurable auth failures and pre-auth
- eed39e3: feat(auth): per-domain subaddress separators
- 4161727: fix(store): read hook mailboxes before the commit
- 1eea9cd: fix(suite): rspamd learn failure log wording
- 0c62013: fix(imap): check SETMETADATA sizes in a loop
- d2b02d5: perf(store): expire pending index builders
- 871ab61: fix(webmail): push title is sender: subject
- c5de1b6: fix(auth): lock the OAuth grant index
- 500b576: fix(groupware): cap VALARM triggers per object
- e0c426d: fix(jmap): rate-limit new push subscriptions
- c6a68cd: fix(search): restart a timed-out FTS5 process
- 876d0aa: fix(store): merge sharing ACL rows in the commit
- 75fa9b2: fix(jmap): EmailDelivery only for delivered mail
- 3885970: fix(imap): limit METADATA size and count
- 22a3460: fix(onboard): async DKIM keygen, serial per domain
- 5344c51: fix(dav): limit property sizes and dead props
- 37f3974: fix(managesieve): unknown commands as other
- ebbf84a: feat(webmail): show sender and subject in push
- 6d74110: fix(auth): bump credential generation atomically
- 83e16b0: fix(webmail): stop S/MIME prototype pollution
- d983a74: fix(jmap): honour jmap.ini allow_insecure
- 367a427: fix(auth): hydrate only the LDAP search page
- 924c4a8: fix(jmap): refuse **proto** method arguments
- 3802699: fix(webmail): show calendar alerts via the worker
- 50bbf8e: fix(dav): undo earlier grants of a refused share
- 4bb31b7: fix(store): send sweep victims a page at a time
- d805ba2: perf(retention): read only holds in force
- 5b9fbda: perf(groupware): convert to JSCalendar once
- 4d65340: perf(store): scan without index only reads rows
- 46350e6: fix(dav): end the session when a request fails
- a7bad1e: fix(webmail): require email EKU on S/MIME signers
- 11402c6: fix(auth): budget passkey and CIMD per address
- 3895738: docs: attach doc comments to their declarations
- 5d48872: fix(jmap): stop Web Push once subs expire
- 84c80e2: fix(jmap): bound WebSocket requests and buffering
- bc40fd5: refactor: reuse drifted address and MIME helpers
- b1a2364: fix(auth): refuse an unusable passkey key
- 7d1837d: refactor(onboard): one DKIM record builder
- 21e3b76: fix(metrics): cap series per metric family
- 3f71139: perf(webmail): fetch only the inline parts in use
- b89522b: fix(webmail): pin a trusted signer to its address
- ad6f3c2: fix(onboard): role DNS creds are operator-only
- 3d6ddfd: fix(imap): stream BINARY decoding
- d0859c5: fix(onboard): bound the ACME order list
- cd8295f: fix(sieve): cap and rate-limit notifications
- 7526ee4: fix(auth): exit 2 on an unknown CLI option
- dcb04f7: fix(webmail): bound search dates and nesting
- ebcb10c: fix(webmail): inert types for decrypted parts
- 03b5fe0: refactor(webmail): share one /set error helper
- 7797948: fix(jmap): split large Web Push messages
- 4b77ec8: refactor(dav): drop dead code and type escapes
- aac39db: fix(groupware): bound generated VTIMEZONE range
- 1c78f50: perf(dav): reuse the directory book per tenant
- dcec04c: fix(blob-pack): close the handle of a failed read
- f34d5a1: fix(imap): encode deep THREAD trees iteratively
- 2a1cb9d: docs(store): s3 keys are required
- 69a300e: perf(auth): read principal pages in 3 queries
- aadaea7: fix(dav): stream collection GET, cap PROPFIND
- 0725275: feat(webmail): name the home-screen app by host
- 7a181b8: fix(bundle): chmod secrets on quickstart --force
- 389e783: fix(webmail): iPhone push needs the Home Screen
- 5ba59bc: perf(store): carry per-user Seen on COPY by uid
- c2f1232: perf(jmap): page attachment flag reads
- fc128f6: refactor(webmail): fix stale comments and names
- c02cf27: perf(mcp): one admin session per tool call
- d4f6508: perf(store): parse groupware rows lazily
- 7dd6288: fix(blob-pack): repair from structured problems
- 7f4ebe3: fix(webmail): skip malformed unsubscribe mailto
- 1c7d8b8: perf(store): bound blobs a shared view tracks
- 3c0d3aa: refactor(jmap): move push receivers into tests
- f99ad32: perf(store): merge shard blob lists in id order
- 532b3f9: fix(groupware): bound TZID lookup and its cache
- fab144d: fix(store): bound open account files
- 07df17c: perf(webmail): bound S/MIME caches
- fdf0932: perf(onboard): save DNS reports once per round
- 6886af7: perf(store): report trimmed VANISHED as ranges
- cb49c19: fix(deliver): bound the RCPT-time expansion
- 891c421: fix(imap): finish NOTIFY work before commands
- 3ee1f24: docs(groupware): attach doc comments to code
- fe3135e: fix(mcp): fit /get calls to maxObjectsInGet
- 10bf16d: fix(onboard): no role DNS creds for tenants
- 90708c4: fix(imap): hide PLAIN/LOGIN when LOGINDISABLED
- 458bce3: chore(deps): drop unused runtime dependencies
- cee53d5: perf(jmap): sweep idle accounts on a timer
- 5eeae08: fix(jmap): bound /get and /parse responses
- 6a43222: fix(jmap): validate Mailbox updates first
- d6abe26: fix(store): hash overlong account file names
- 5f460a2: perf(auth): cacheable KV reads in SqlKeyValueStore
- eeecc7f: perf(dav): collect busy periods in linear time
- 6b9ea04: fix(auth): route passkeys in a routed directory
- 8fdc3b4: fix(groupware): read data keys as own properties
- a0a072e: perf(jmap): cap expanded occurrences per query
- 3efd20f: fix(lists): expire and rate-limit held posts
- 3777916: fix(auth): quote the path in admin audit lines
- cedb837: perf(onboard): one domain listing for to-do counts
- 805c575: fix(store): log a failed beacon after a commit
- 6008cb5: fix(store): cap dead properties per collection
- 1db3769: perf(dav): read proxy levels once per request
- 18f90b7: fix(retention): fail closed on ownerless holds
- 8234ed6: fix(webmail): read unknown time zones as UTC
- 4bdd3d4: fix(webmail): cache only the shell, per build
- 1f11ef8: fix(store): refuse unknown gw._ and blob._ RPCs
- 3aed86b: perf(imap): SEARCH sequence sets as UID ranges
- dceba9f: fix(dav): cap XML nodes per request body
- c508655: fix(webmail): no leaked object URLs or observers
- 34aeb9d: fix(jmap): bound and index Blob/lookup
- c17abac: refactor(imap): fields and doc comments in place
- 38d42fa: fix(webmail): links keep the shared account
- c252116: fix(jmap): VAPID contact is the server postmaster
- 73fea98: fix(blob-pack): keep synchronous=OFF after retire
- 0264a8a: refactor(bundle): no auth secret read-back
- f98fee6: perf(autoconfig): parse signing creds once
- 4c5ecd0: perf(managesieve): no literal recopying
- 822d0b0: fix(jmap): stop writing when the client leaves
- 32035aa: fix(deps): keep ipaddr.js, allow mailauth 8.x
- 00ad950: fix(jmap): answer repeated Blob/lookup names once
- 889bb13: fix(notify): drop IPC peers that stop reading
- 84add59: fix(dav): cap iTIP recipients per write
- 50bca1d: perf(store): cap search candidates per text term
- 12851e9: perf(lists): count archive months once per change
- 6b9d5eb: fix(store): shared MOVE overwrite needs w
- bb6c6a9: refactor(deliver): drop unused Sieve action types
- 069451c: docs(jmap): attach doc comments correctly
- 9d94a41: fix(sieve): share runner options with imapsieve
- 33e3ba8: fix(jmap): bound attachment and media sizes
- 87166ac: fix(dav): cap search criteria, hrefs, attendees
- e09a3c6: fix(store): make notifier unsubscribe idempotent
- 89ddb15: fix(store): one case-insensitive isPrivate
- 675cb98: perf(jmap): cache push states, prune old objects
- 8d31f63: perf(jmap): share the directory book per tenant
- 4431924: fix(groupware): cap VTIMEZONE onsets
- 878e17e: fix(admin-ui): keep unsaved list settings
- 6129d26: perf(admin-ui): load group members in one call
- eed39e3: fix(lists): + addresses ignore domain separators
- fa2b798: perf(jmap): bound the /changes replay window
- 03a289a: fix(groupware): tell rule instances of fast rules
- a42aa9e: chore(auth): fix shadowed name, stale doc path
- 24a2354: fix: keep the VAPID key pair across restarts
- 0c7b37c: fix(groupware): refuse bad names in serializers
- efe8b69: fix(lists): escape paths in admin API and archive
- 2f1eb00: perf(imap): list in linear time, cache shares
- a986e62: docs(search): say which FTS5 files stay open
- 72c0f8e: perf(webmail): linear-time bulk mail actions
- 296a9c1: perf(sieve): upload a script blob only on request
- 860e04b: fix(jmap): check the MDN recipient is a mailbox
- e659f9d: fix(auth): one server secret across workers
- ee9fe3c: fix(dav): reserve shared- collection names
- 0a448bc: perf(webmail): sanitise rich text once per pause
- 642fe70: fix(search): survive a failed FTS5 fork
- d07e9e9: fix(dav): cap XML attributes, chain ns scopes
- 24a2354: fix: name the denied write and the owner fix
- 9b49a9b: fix(auth): require a full GCM tag to unseal
- eb076b4: fix(ui): report failures, move stray doc comments
- b01016f: fix(store): escape $-keys in the RPC codec
- 280ed3c: fix(dav): apply CalDAV-Timezones and jCal on GET
- 911a30a: fix(blob-pack): fail reads of a short segment
- f2f79a7: fix(imap): stream URLFETCH data, cap URLs
- 5bc2787: perf(webmail): cache only the open thread bodies
- 793f61e: perf(search): close idle FTS5 account files
- 91b5dee: fix(dav): name UID conflicts in written account
- 18b3eae: fix(webmail): PNG home-screen icons for iOS
- eed39e3: fix(auth): cut a subaddress at the longest match
- d1402c0: fix(mcp): evict only ended rate windows
- 139c8f3: fix(store): thread deep reply chains iteratively
- e0dca90: fix(groupware): index absolute alarms once
- c437bd9: fix(notify): retry on Redis errors, skip bad data
- 21c5ea6: fix(groupware): read vCard groups in linear time
- fd7b0fc: feat(retention)!: async POST /runs, poll by id
- 9b94dc7: fix(retention): constant-time admin token check
- 5e5ace1: perf(webmail): reuse date formats in the list
- 128d9ee: perf(jmap): read due alerts once per tick
- 8ce33ad: fix(store): settle a failed COMMIT in its round
- abd4d8e: fix(store): forget groupware on deleteAccount
- 9e3ed24: fix(onboard): drop stale SPF terms on publish
- d20b682: refactor(store): move the sharing matrix to tests
- e0223ed: fix(webmail): keep the old draft if a save fails
- e2eeef8: fix(sieve): keep tracking out of script reloads
- 1485ae4: fix(imap): send NUL in BODY[] as 0x80 always
- f27570b: fix(auth): throttle TOTP confirm and disable
- 6998f5c: fix(webmail): trust iTIP only from the organizer
- 230c031: fix(store): log failed in-process search indexing
- 82130cb: fix(jmap): refuse malformed sort and filter args
- 9010be0: fix(dav): leave dead-prop limits to the store
- 5f49aa0: refactor(ui): one file saver, one app link
- 472da9a: fix(mcp): validate own argument properties
- 631f059: fix(admin-ui): page accounts and groups lists
- 0e1de56: fix(groupware): match overrides in linear time
- 1375b57: fix(sieve): :detail follows address resolution
- ebbf84a: fix(webmail): push only for delivered mail
- 50a4865: fix(groupware): read years 0-99 as written
- c92eb92: fix(webmail): keep updates the server applied
- 09d1c43: fix(mcp): tool error on refused Sieve upload
- 0e2b9a2: fix(retention): 400 on malformed path escapes
- e608faa: fix(store): retry a failed free/busy template
- fc7573b: fix(imap): one PARTIAL slice, strict SASL base64
- 6802225: fix(jmap): read only Blob/upload source ranges
- 830778f: perf(admin-ui): fewer credential and search calls
- 18258c2: fix(store): page large commits when indexing
- Updated dependencies [eed39e3]
- Updated dependencies [537ebde]
- Updated dependencies [bd2071d]
- Updated dependencies [c0af896]
- Updated dependencies [e763580]
- Updated dependencies [ce13dcd]
- Updated dependencies [c815b50]
- Updated dependencies [24a2354]
- Updated dependencies [d64d4e9]
- Updated dependencies [a00a2db]
- Updated dependencies [e61f9f6]
- Updated dependencies [55ff916]
- Updated dependencies [c2d5303]
- Updated dependencies [5624ba5]
- Updated dependencies [97c4c82]
- Updated dependencies [3c673f9]
- Updated dependencies [848eaee]
- Updated dependencies [a951f46]
- Updated dependencies [93024eb]
- Updated dependencies [21e3b76]
- Updated dependencies [b1513fc]
- Updated dependencies [cd8295f]
- Updated dependencies [4d3f9bc]
- Updated dependencies [24a2354]
- Updated dependencies [fd727ea]
- Updated dependencies [bd7243f]
- Updated dependencies [1ea4831]
- Updated dependencies [c73f952]
- Updated dependencies [24a2354]
- Updated dependencies [c557990]
- Updated dependencies [f8cbf84]
- Updated dependencies [0be8b4a]
- Updated dependencies [351361b]
- Updated dependencies [0725275]
- Updated dependencies [49904a8]
- Updated dependencies [24a2354]
- Updated dependencies [31790c2]
- Updated dependencies [90a89ef]
- Updated dependencies [d5ea665]
- Updated dependencies [21da2bf]
- Updated dependencies [24a2354]
- Updated dependencies [0ffb919]
- Updated dependencies [df2290e]
- Updated dependencies [3e7c268]
- Updated dependencies [51fa82a]
- Updated dependencies [2c2252c]
- Updated dependencies [45b15af]
- Updated dependencies [83c0afe]
- Updated dependencies [e29d5ee]
- Updated dependencies [8cdbe88]
- Updated dependencies [a8d93a8]
- Updated dependencies [3461499]
- Updated dependencies [25b8d64]
- Updated dependencies [8e7e068]
- Updated dependencies [458bce3]
- Updated dependencies [a2da8c4]
- Updated dependencies [37933c0]
- Updated dependencies [a9b5d15]
- Updated dependencies [4d115b9]
- Updated dependencies [29b7dcf]
- Updated dependencies [498c83c]
- Updated dependencies [4a24b81]
- Updated dependencies [adbf2ad]
- Updated dependencies [c9c6a9f]
- Updated dependencies [420655c]
- Updated dependencies [405275e]
- Updated dependencies [32035aa]
- Updated dependencies [b48b489]
- Updated dependencies [1c573f4]
- Updated dependencies [e23e6bd]
- Updated dependencies [552c87a]
- Updated dependencies [0bf63e9]
- Updated dependencies [9d37f7f]
- Updated dependencies [dc51fa2]
- Updated dependencies [93dae27]
- Updated dependencies [938fee3]
- Updated dependencies [fee505b]
- Updated dependencies [0a5035a]
- Updated dependencies [ad01c74]
- Updated dependencies [0e85005]
- Updated dependencies [24a2354]
- Updated dependencies [9c4c10c]
- Updated dependencies [341e832]
- Updated dependencies [5875904]
- Updated dependencies [5ae5a56]
- Updated dependencies [bdcc59f]
- Updated dependencies [b62862d]
- Updated dependencies [efaf93b]
- Updated dependencies [a57175a]
- Updated dependencies [24a2354]
- Updated dependencies [f39c1d6]
- Updated dependencies [f043da0]
- Updated dependencies [f64903c]
- Updated dependencies [ecb468b]
- Updated dependencies [0303277]
- Updated dependencies [1375b57]
- Updated dependencies [5782e91]
  - haraka@4.0.0-alpha.13
  - @haraka/smtp@4.0.0-alpha.5
  - @haraka/sieve@4.0.0-alpha.5
  - @haraka/message-index@4.0.0-alpha.4

## 4.0.0-alpha.12

### Patch Changes

- 5187a8e: fix(arc): log ARC sealing once per process
- 71a6478: feat(mcp): --user and --password-file for sudo
- ad90f39: fix(auth): user add prints one line
- 01f1683: fix(auth): one-line output for role, enable, domain
- Updated dependencies [6f348dd]
- Updated dependencies [7bc0690]
- Updated dependencies [e1c7e76]
- Updated dependencies [5f59a98]
- Updated dependencies [5f59a98]
- Updated dependencies [405f39a]
- Updated dependencies [6f348dd]
- Updated dependencies [7bc0690]
- Updated dependencies [7faa477]
- Updated dependencies [6f348dd]
  - haraka@4.0.0-alpha.12

## 4.0.0-alpha.11

### Patch Changes

- 65695e1: fix(auth): say a re-added user already exists
- 2b2da93: fix(onboard): name a null MX in the DNS check
- 0292ab3: fix(lists): homepage shows the full address, wider
- bd48c0e: fix(onboard): name a null MX in the DNS preview
- b667453: fix(quickstart): point at the service setup
- b667453: fix(quickstart): bind :: when an --ip is IPv6
- b667453: fix(docker): put haraka-suite on PATH
- 65695e1: fix(cli): one line for an unreadable install
- Updated dependencies [65695e1]
  - haraka@4.0.0-alpha.11

## 4.0.0-alpha.10

### Patch Changes

- Updated dependencies [fea6d33]
- 490a189: fix(admin-ui): show which lists have held posts
- dc80bbd: fix(bundle): quickstart pins no display name
- 0a6dedb: fix(webmail): show the tab badge while hidden
- d503c0d: fix(admin-ui): title follows the request's host
- d503c0d: fix(webmail): title follows the request's host
- 9ed6d1b: fix(auth): OAuth pages name the request's host
- 9ed6d1b: fix(mcp): resource_name is the request's host
- Updated dependencies [582470e]
- Updated dependencies [5d2a269]
- Updated dependencies [5d2a269]
  - haraka@4.0.0-alpha.10

## 4.0.0-alpha.8

### Patch Changes

- 276b7dc: feat(lists): read held posts in the admin UI
- 8fa1072: feat(webmail): new-mail badge in the tab
- b4c90c6: feat(admin-ui): to-do red dots in nav and webmail
- Updated dependencies [97ab747]
- Updated dependencies [8e85edf]
  - haraka@4.0.0-alpha.8

## 4.0.0-alpha.7

### Patch Changes

- Updated dependencies [72d8e32]
  - haraka@4.0.0-alpha.7

## 4.0.0-alpha.6

### Patch Changes

- 32183e7: fix: accept RCPT TO:<Postmaster> (RFC 5321 §4.5.1), delivered to smtp.ini `postmaster`, else postmaster@ the first local domain; 451 when a rcpt plugin removes the recipient
- 29ad305: feat(auth): role addresses for every new domain
- Updated dependencies [1a2a07d]
- Updated dependencies [78c4bfd]
- Updated dependencies [dfddcd6]
- Updated dependencies [32183e7]
- Updated dependencies [29ad305]
- Updated dependencies [08ccbd4]
  - haraka@4.0.0-alpha.6

## 4.0.0-alpha.5

### Patch Changes

- Updated dependencies [b3f8d80]
  - haraka@4.0.0-alpha.5

## 4.0.0-alpha.4

### Patch Changes

- 5807c74: fix(lmtp): refuse recipients past max_recipients
- c20b192: dep: @haraka/tld 2.1.1
- Updated dependencies [69256ce]
- Updated dependencies [7652a2e]
- Updated dependencies [5138868]
- Updated dependencies [f2ad997]
- Updated dependencies [ce4c7ed]
- Updated dependencies [97eebdc]
- Updated dependencies [41218d8]
- Updated dependencies [7de72da]
- Updated dependencies [1e373c3]
- Updated dependencies [69256ce]
- Updated dependencies [69256ce]
- Updated dependencies [4e77537]
- Updated dependencies [befa1ed]
- Updated dependencies [b8863c3]
- Updated dependencies [dbf9f5c]
- Updated dependencies [4e77537]
- Updated dependencies [c20b192]
- Updated dependencies [c4b851e]
- Updated dependencies [0a58dc7]
  - haraka@4.0.0-alpha.4
  - @haraka/smtp@4.0.0-alpha.4
  - @haraka/sieve@4.0.0-alpha.4
