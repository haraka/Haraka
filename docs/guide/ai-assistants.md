# AI assistants (MCP)

Haraka has a Model Context Protocol server at `https://<your mail host>/mcp`. An AI assistant that speaks MCP (Claude
Desktop, Claude Code, VS Code, Cursor and others) can then search and read your mail, write drafts, file messages,
manage events and contacts, and edit your mail filters, as you. Each assistant asks for permission once, in the
browser, with your normal mail password (and TOTP or passkey).

## Turn it on

Quickstart installs have it on. Otherwise add `haraka-suite/mcp` to `config/services` (after `haraka-suite/auth` and
`haraka-suite/jmap`) and write `config/mcp.ini`:

```ini
[main]
enabled=true
; the URL clients use, when the server sits behind a proxy
public_url=https://mail.example.com
```

The endpoint needs HTTPS for remote clients. OAuth settings (token lifetimes, client registration) are in
`config/auth.ini [oauth]`.

## Connect an assistant

Use the URL `https://mail.example.com/mcp`. The assistant opens a browser window: sign in, untick anything you do not
want to allow, choose how much mail it may see (below), and press **Allow**.

- **Claude Code**: `claude mcp add --transport http haraka https://mail.example.com/mcp`, then run `/mcp` in a session
  and choose _Authenticate_.
- **Claude Desktop / claude.ai**: _Settings → Connectors → Add custom connector_, URL as above. Claude connects from
  Anthropic's servers, so the mail host must be reachable from the internet.
- **VS Code**: add to `.vscode/mcp.json`: `{ "servers": { "haraka": { "type": "http", "url": "https://mail.example.com/mcp" } } }`.
- **Cursor**: add to `~/.cursor/mcp.json`: `{ "mcpServers": { "haraka": { "url": "https://mail.example.com/mcp" } } }`.
- **Any other MCP client**: give it the URL; it finds the sign-in on its own (OAuth discovery from the server's
  401 answer, then registration and the browser sign-in). The client must support MCP's Streamable HTTP transport
  and OAuth. For a client that wants a pre-registered client id, use dynamic registration at `/oauth/register`.
- **MCP Inspector** (testing): `npx @modelcontextprotocol/inspector`, transport _Streamable HTTP_. The Inspector runs
  in the browser at `http://localhost:6274`; allow that origin with `origins=http://localhost:6274` in `mcp.ini`.

## What an assistant may do

| Permission                                              | Tools                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Read and search your mail (`mail:read`)                 | search, read a message or a conversation, list folders, list masked addresses                                 |
| Write drafts, move, flag and delete mail (`mail:write`) | save drafts, move/archive, mark read or flagged, move to Trash; make and change masked addresses              |
| Send mail as you (`mail:send`)                          | send a draft or a new message                                                                                 |
| Calendars (`calendar:read`, `calendar:write`)           | list events, free/busy, create (also with a video call), change and delete events; list, make and change booking pages, list bookings  |
| Contacts (`contacts:read`, `contacts:write`)            | search, create and change contacts                                                                            |
| Files (`files:read`, `files:write`)                     | list folders, read file details and the text of small text files, add a text file, move files to Trash; both are off unless you tick them |
| Mail filters (`filters:write`)                          | read and replace your Sieve filters; filters that forward, auto-reply, notify or reject also need `mail:send` |

Sending is off unless you tick it. Without it the assistant can only save drafts for you to review and send. Clients
that support it ask you to confirm the recipients and subject before each send.

Messages from other people can contain text written to trick an assistant. Haraka marks message, event and contact
content as untrusted in every answer, and no single tool both reads mail and sends it. Still, grant only what you need.
What these defaults do and do not prevent: [MCP threat model](../reference/mcp-threat-model.md).

## How much history an assistant sees

The consent page asks **How much history can it see?**: the last 7 days, 30 days, 90 days, a year, or everything. 90 days
is preselected. The window counts back from each call and also applies to shared accounts the assistant reaches.

- Search returns only mail received inside the window. An earlier `after` is raised to the window start.
- A message older than the window answers as if it did not exist, whether the assistant reads, moves, flags, trashes,
  replies to or sends it. A conversation shows only its messages inside the window.
- Folder lists leave out message counts; a search with `mailbox` and `unread` counts mail inside the window.
- Calendar events that ended before the window are hidden. Ongoing and future events, and series with an occurrence
  inside the window, stay. Free/busy and contacts are not limited.
- Files added or changed before the window are hidden: the assistant lists, reads and writes only files whose created
  or modified time is inside it. Folders stay visible by name. A file outside the window answers as if it did not exist.
  A file that is uploaded again counts as new. With a limit, the assistant can move files to Trash but not folders.
- Tool descriptions and search results name the limit, so the assistant does not take the mailbox for empty.

Text quoted inside a message in the window stays visible. An assistant connected before the choice existed has no limit.
Connected apps show "limited to the last N days". To change the window, connect the assistant again and choose anew, or
disconnect it first.

## Disconnect an assistant

Each connected assistant is listed at `GET /api/v1/me/oauth/grants` (webmail and admin settings show the same
list); `DELETE /api/v1/me/oauth/grants/<id>` ends its access at once. Operators list and revoke any user's grants at
`/api/v1/oauth/grants?principal=<id>`. Disabling an account ends all its assistants' access.

## Operators

An operator's assistant can also run the server: queue statistics, listing, inspecting, retrying and discarding
queued mail, health and key counters, the DNS doctor, account list/create/disable, app-password reset, and delivery
results by queue or transaction id. Over `/mcp` this needs the **Operate the server** (`admin`) permission, which the
consent page offers only to accounts with the operator role.

On the mail host itself, `haraka-suite mcp` serves the same tools over stdio to a local client such as Claude Code.
It runs as the `haraka` user, as only that user reads `/srv/haraka`, and signs in as an operator. Make an operator
account for the assistant, with a random password in a file only `haraka` reads:

```sh
sudo -u haraka sh -c 'umask 077; head -c 24 /dev/urandom | base64 > /srv/haraka/mcp.password'
sudo -u haraka sh -c '/usr/local/bin/haraka-suite auth -c /srv/haraka user add mcp@example.com --operator --password-stdin < /srv/haraka/mcp.password'
```

The client starts the command without a terminal, where sudo cannot ask for your password. Allow this one command
without it:

```sh
echo "$USER ALL=(haraka) NOPASSWD: /usr/local/bin/haraka-suite mcp -c /srv/haraka --user mcp@example.com --password-file /srv/haraka/mcp.password" | sudo tee /etc/sudoers.d/haraka-mcp
sudo chmod 0440 /etc/sudoers.d/haraka-mcp
sudo visudo -c
```

Then add it to Claude Code:

```sh
claude mcp add haraka-ops -- sudo -n -u haraka /usr/local/bin/haraka-suite mcp -c /srv/haraka --user mcp@example.com --password-file /srv/haraka/mcp.password
```

or to the JSON config of another client (Claude Desktop, Cursor, a project's `.mcp.json`):

```json
{
  "mcpServers": {
    "haraka-ops": {
      "command": "sudo",
      "args": [
        "-n",
        "-u",
        "haraka",
        "/usr/local/bin/haraka-suite",
        "mcp",
        "-c",
        "/srv/haraka",
        "--user",
        "mcp@example.com",
        "--password-file",
        "/srv/haraka/mcp.password"
      ]
    }
  }
}
```

The password stays out of the command line, where `ps` shows it, and out of the environment, which sudo resets. `-n`
makes sudo fail at once when the sudoers line is missing. The audit lines name `mcp@example.com`. Run as a user that
reads the install (a checkout trial), `haraka-suite mcp` also takes `HARAKA_USER` and `HARAKA_PASSWORD`, or
`HARAKA_TOKEN` (a session token from `POST /auth/token`); without credentials, the http.ini admin token reaches only
the queue, health and explain routes.

## Limits

`mcp.ini [limits]`: 60 tool calls per minute per assistant, 50 results per list, message bodies cut at 20,000
characters. Every tool call is logged (`mcp call tool=… account=… outcome=…`).
