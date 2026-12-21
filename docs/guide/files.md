# Files

Every account gets a private file area: folders and files, kept on the server next to the mail. You reach it three
ways, and all three show the same files:

- **WebDAV** at `https://<host>/dav/files/<account>/`: mount it in Finder, Windows Explorer or `rclone`, or open files
  straight from Office.
- **The webmail**: the Files view uploads, downloads, moves, shares and restores.
- **JMAP FileNode**, for programs. It is an [experimental](#jmap-filenode-experimental) draft standard.

Files is not a sync client, a document editor or a link-sharing service. There are no public links, no file versions
and no search inside file content. See [Limits](#limits).

The WebDAV and JMAP surface, error codes and limits are in the [Files reference](../reference/files.md).

## Turn it on or off

Files is on by default. Switch it off where you need to:

| What | How |
| --- | --- |
| Everything | `files.ini [main] enabled = false`. WebDAV, JMAP, the webmail and MCP then offer no files. The data stays. |
| One protocol | `dav.ini [files] enabled = false` (WebDAV) or `jmap.ini [files] enabled = false` (JMAP and the webmail). |
| One domain | Admin UI → Domains → the domain → **Files**: untick **File storage for accounts of this domain**. Accounts whose primary address is on that domain then have no files over any protocol. Files already stored stay. |

Every key is in the [configuration reference](../reference/generated/config.md#filesini).

## Mount the files

Use the account's full email address as the user name, and an **app password** as the password. Create one in the
webmail under Settings, with the scope `files`: it opens the file mounts and nothing else, so a drive saved on a
computer cannot read mail. A password with scope `http` or no scope also works. Use one app password per computer. A
TOTP account cannot use its normal password over WebDAV, so it needs one.

Your URL is `https://<host>/dav/files/<account>/`. `<account>` is an id the server gives you. **My account** in the
admin UI (`https://<host>/admin/`) shows the complete address with a copy button. The address `https://<host>/dav/files/`
also works: it holds one folder, named by that id.

Mounting needs HTTPS. Windows and Office refuse a password over plain HTTP, and the server does the same unless it
runs with `allow_insecure` for development.

### macOS Finder

1. In Finder choose **Go → Connect to Server** (⌘K).
2. Type the URL and press **Connect**.
3. Choose **Registered User**. Enter your email address and the app password. Tick **Remember this password in my
   keychain** if you want it kept.

The drive appears in the sidebar under Locations. Finder shows the free space from your quota.

Finder writes `.DS_Store` and `._name` files into folders it opens. The server treats them as debris: deleting them
removes them for good. To stop Finder writing `.DS_Store` on network drives, run
`defaults write com.apple.desktopservices DSDontWriteNetworkStores true`.

### Windows

1. Turn on the **WebClient** service: Services → WebClient → Start (set it to Automatic).
2. Open **This PC → Map network drive**. Pick a drive letter.
3. In **Folder** type the URL. Tick **Connect using different credentials** and **Finish**.
4. Enter your email address and the app password.

From a command prompt:

```
net use Z: https://mail.example.com/dav/files/<account>/ /user:you@example.com *
```

Windows limits what the WebClient service accepts. These are Windows settings, not server settings:

- A file above 50 000 000 bytes does not download until you raise `FileSizeLimitInBytes` (at most 4 GB) in the registry
  at `HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters`. Restart the WebClient service afterwards.
- Every request must finish within 60 seconds (`SendReceiveTimeoutInSec`), and an upload over 30 minutes fails.
- A folder with more than about a thousand entries may not list.
- After a failed attempt Windows remembers for 60 seconds that the server is not WebDAV. Wait, or restart the service.
- "System error 67" means the URL is plain HTTP. Use HTTPS.

Microsoft Office opens a document from the mapped drive for editing, takes a lock while it is open and saves back
over WebDAV. If another user holds the lock, Office opens the file read-only. A lock the owner abandons ends by itself
after at most one hour.

### iPhone and iPad

The Files app connects to SMB servers only, so it cannot mount WebDAV. Use an app that speaks WebDAV (for example
Documents, or Cyberduck for iOS) with the URL, your email address and an app password. The webmail's Files view
works in Safari.

### rclone

```ini
[haraka]
type = webdav
url = https://mail.example.com/dav/files/<account>/
vendor = rclone
user = you@example.com
pass = <output of: rclone obscure APP-PASSWORD>
```

```
rclone ls haraka:
rclone sync ~/Documents haraka:Documents
rclone mount haraka: ~/haraka
```

`vendor = rclone` keeps file modification times. The server stores no checksums, so `rclone sync` compares size and
time; `--checksum` does not work. Names that differ only by letter case are the same name here: syncing a Linux tree
that holds both `Foo` and `foo` fails on the second.

### Other clients

Cyberduck and Mountain Duck work with the same URL and credentials. Mountain Duck takes a lock when a file is opened.
Cyberduck cannot save file metadata, because the server stores no WebDAV dead properties. `curl -T file URL --user
you@example.com` uploads one file.

## Names

Names follow rules that every client can live with:

- Names are unique inside a folder ignoring letter case: `Report.pdf` and `report.PDF` cannot both exist. The case you
  typed is kept.
- At most 255 bytes of UTF-8. A path may hold at most 1 024 bytes and 32 levels of folders.
- No `/`, no control characters and none of `< > : " \ | ? *`. A name must not end in a space or a dot.
- `Trash` and `Shared with me` are reserved at the top level.
- Unicode is stored in its composed form (NFC). A Mac's decomposed name finds the same file.

## Trash

Deleting in the webmail or over WebDAV moves the file or folder to the top-level **Trash** folder. Trash keeps the
original folder, so **Restore** puts it back. If that folder is gone, it goes to the top level and you are told.

- Trash counts against your quota until it is emptied.
- Items in Trash older than `files.ini [trash] keep` (30 days) are deleted for good by an hourly sweep.
- Deleting inside Trash, **Empty Trash** and **Delete forever** remove files for good.
- Debris that programs create and drop on every save (`.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`, `~$*`,
  `.~lock.*#`, `*.tmp`, `*.swp`) is deleted for good, not trashed.
- A file you replace by saving over it is not kept. There are no versions.

Disk space comes back later: the bytes of a purged file are removed by the next blob garbage collection, which runs
daily (`store.ini [gc] interval`) or on demand with `haraka store gc`. A blob is kept for 48 hours after the last
thing named it.

## Sharing

Share a **folder** with another user of this server, in the webmail: open the folder's menu, choose **Share**, and pick
a person or a group.

| Level | The person can |
| --- | --- |
| Can view | list and read |
| Can edit | also add, rename, move, replace and delete |
| Can edit and share | also share the folder further |

- The folder and everything in it get the access. Access comes from the folder or any folder above it, so moving a
  folder into a shared folder shares it.
- There are no public links, and no sharing with people on other servers.
- A person who deletes something in your shared folder moves it to **your** Trash. They cannot see your Trash.
- The person sees it under **Shared with me** in the webmail and can hide it. Over WebDAV, a top-level folder
  named **Shared with me** lists each shared folder as `<folder> (<owner>)`.
- Sharing is set in the webmail and JMAP. WebDAV only follows what is shared.

## Storage and quota

Files and mail share **one** quota, the account's Storage limit. The admin sets it under Accounts → the account →
Quota. Calendars and contacts must fit in what mail and files leave.

- Files never make mail bounce. Mail delivery ignores the space files use.
- An upload is refused when mail and files together would exceed the quota. WebDAV answers `507 Insufficient
  Storage`; the webmail says there is not enough storage.
- Trash counts. Empty it to free space.
- With no quota set, only the disk limits an account.

The admin UI shows each account's usage next to its quota.

## Limits

| What | Limit |
| --- | --- |
| Size of one file | 2 GB by default; `files.ini [limits] max_file_size`, at most 5 GiB. |
| Files and folders in one account | 1 000 000 by default; `[limits] max_nodes`, 0 for no limit. |
| Entries in one folder | 100 000 |
| Entries in one copy | 10 000 |
| Uploads in the webmail | The browser sends a file up to the server's JMAP upload size (50 MB by default), larger ones in one direct request. |

Uploads are not resumable. If a connection drops during an upload, nothing is stored and the old file stays.

Behind a reverse proxy, raise the proxy's body size limit and read and send timeouts to match, or large uploads fail
at the proxy.

## JMAP FileNode (experimental)

The server offers `urn:ietf:params:jmap:filenode`, the capability of
[draft-ietf-jmap-filenode-22](https://datatracker.ietf.org/doc/draft-ietf-jmap-filenode/). The draft is not a standard.
Names, properties and behaviour can change in the next draft, and the server follows it. The session also lists
`https://harakamail.com/jmap/filenode-draft` with `"revision": 22` and `"experimental": true`; read it before you rely on
a wire format.

Use it for programs. The [reference](../reference/files.md#jmap) lists what is supported, what the server adds
(`harakamail.com:trashedFrom`) and what it leaves out.

## Backups and garbage collection

File bytes live in the blob store and the folder tree in the account databases, so the normal
[backup](README.md#backups) covers files. Keep the blob garbage collection from running between the two backup steps
(see there).

## Security

- Every download carries `Content-Disposition: attachment`, a `Content-Security-Policy` of `default-src 'none';
  sandbox` and `X-Content-Type-Options: nosniff`, on WebDAV and JMAP alike. The server serves your files from the same
  address as the webmail, so a browser must never display them as a page.
- `/dav/files` takes only Basic (app passwords) and Bearer tokens. The webmail's cookie is refused there.
- A drive mounted on a shared computer keeps the app password. Revoke it in Settings when you lose the computer.
- A file's media type is whatever the client sent. The server does not scan files.
- Under a legal hold, removed files stay on the server as hidden copies: [reference](../reference/files.md#legal-hold).
