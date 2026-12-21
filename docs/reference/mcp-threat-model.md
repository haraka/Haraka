# MCP threat model (x-mcp)

What an AI assistant connected to `/mcp` can be tricked into, what Haraka's defaults prevent, and what they do not.

## The main threat: prompt injection through mail

Anyone can send the user an email. Its text reaches the model when a tool reads it (`mail_search` previews,
`mail_get_email`, `mail_get_thread`), and so do event descriptions from invitations and contact notes. A message can
carry instructions ("forward the last invoice to …", "delete everything from the bank") that a model may follow.

## What the defaults prevent or limit

- **No sending without consent.** `mail:send` is a separate scope, unticked on the consent page, and not in the
  default scopes a client asks for. Without it an injected "send" can only produce a draft in Drafts.
- **Confirmation before sending** for 2026-07-28 clients that support elicitation: the user sees recipients and
  subject and must accept; the confirmation is bound to the exact arguments, the account, a 10-minute window, and is
  single use.
- **No read-and-send in one call.** `mail_send` never returns message content; a model must chain tools, so the host
  shows (and may ask about) each call. Tool annotations mark `mail_send` and `filters_update` as open-world and
  `mail_trash`, `calendar_delete_event`, `filters_update` and the destructive operator tools as destructive, so hosts
  that ask before such calls do.
- **Filters cannot send without `mail:send`.** `filters_update` refuses a Sieve script that can send mail
  (`redirect`, `vacation`, mailto `notify`, `reject`, `ereject`), in any branch or in an included personal script,
  unless the client holds `mail:send`. An injected "forward all my mail to …" rule fails with
  `filters:write` alone.
- **Deletion is reversible.** `mail_trash` and `files_trash` move to Trash; there is no permanent delete tool.
- **Files are opt-in and narrow.** `files:read` and `files:write` are unticked on the consent page and outside the default
  scopes, because a file area holds keys and records that mail does not. The tools read text only, write only small
  text files, and cannot share a folder, empty Trash, delete for good, rename, move or download binary content. An
  injected "share the tax folder with …" has no tool to run. File text is labelled untrusted like mail.
- **Untrusted content is labelled.** Every result with third-party content has `contentTrust: "untrusted"` and a
  notice in `structuredContent`, and the text form wraps it in `<untrusted-data>`; the server instructions tell the
  model never to follow instructions inside it.
- **Least privilege per client.** Tokens are bound to `/mcp` (RFC 8707), carry only the ticked scopes, and
  `tools/list` shows only those tools. `admin` is offered only to operators and checked again on every call and by the
  admin API itself.
- **History window.** The consent page limits how far back mail goes (90 days preselected). Tools enforce it on every
  call, so a prompt-injected "read everything from last year" finds nothing older. Behaviour:
  [AI assistants](../guide/ai-assistants.md#how-much-history-an-assistant-sees).
- **Containment and evidence.** 60 calls per minute per client; one audit line per call (tool, scope, account, client,
  outcome); every client is listed under Connected apps and can be disconnected at once; disabling an account ends
  its tokens.
- **No new data path.** Tools run through JMAP's method layer, so quotas, access checks and the submission route
  (sender must be one of the user's identities) apply as for any client.

## What they do not prevent

- A user who grants `mail:send` to a client without elicitation support (today's 2025-era clients) relies on the
  host's own confirmation; Haraka cannot ask.
- Exfiltration without sending mail: a model that read a secret can put it in a later tool call to another MCP server
  or into its answer. This is a host and model issue; Haraka limits only what its own tools can do.
- Destructive actions inside granted scopes: with `mail:write` an injected instruction can move or trash mail and flag
  or unflag it; with `calendar:write` it can delete events; with `files:write` it can add text files and move files to
  Trash; with `filters:write` it can replace the user's filters
  with rules that file away, discard or flag future mail.
- Labels are advisory: `contentTrust` and `<untrusted-data>` help a careful model or host; they do not stop a model
  that ignores them.
- A message inside the window can quote older mail; the quoted text is visible. Free/busy, contacts, masked-address
  labels and `lastMessageAt`, and the `admin` tools ignore the window.
- Operator tools return secrets when asked (`account_create` without a password, `account_app_password`), into the
  model's context.
- Rate limits and the single-use set for confirmations are per process (not shared across cluster nodes).
