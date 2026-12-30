# DMARC reports

Mailbox providers send aggregate DMARC reports to the `rua` addresses of a domain's DMARC record
([RFC 7489 §7.2](https://www.rfc-editor.org/rfc/rfc7489#section-7.2)). Each report is a gzip or zip file of XML that
counts the mail the provider saw from your domain, by sending IP address, with its SPF and DKIM results. Haraka can
read these reports for you: it keeps the numbers in its directory database and files the mail out of your inbox.

## Turn it on

Reports are read only when both switches are on. Both are off by default.

1. `dmarc_reports.ini [main] enabled = true`. Every key is in the
   [configuration reference](../reference/generated/config.md#dmarc_reportsini).
2. The domain: `haraka auth domain set example.com --dmarc-reports on`, or `"dmarcReports": true` in
   `PUT /api/v1/directory/domains/example.com` (the [directory API](../reference/auth-api.md)).

The domain's DMARC record must name an address that delivers to an account here, for example
`_dmarc.example.com TXT "v=DMARC1; p=none; rua=mailto:postmaster@example.com"`. The address may be an alias. The
onboarding records use `postmaster@` unless `onboard.ini` names another.

Haraka looks the record up when a message arrives and keeps it for its TTL. If a lookup fails it keeps using the last
answer.

## What happens to a message

A message to a `rua` address of a domain that has reports on, that has a gzip, zip or XML attachment or a `Report-ID`
in its subject, is read as a report. Mail to the same address that is not report-shaped is delivered as usual.

| Case                                                       | Data                                       | The message                           |
| ---------------------------------------------------------- | ------------------------------------------ | ------------------------------------- |
| A report for the domain or one of its subdomains           | Stored                                     | Filed                                 |
| The same report again (same sender, report id and domain)  | Not stored twice                           | Filed                                 |
| A report for another domain                                | Discarded; logged once per reporting organization | Filed                          |
| A report that cannot be read                               | A failure row with the reason              | Filed                                 |
| Larger than `max_report_bytes`, or not a report            | None                                       | Delivered as usual                    |
| Any error while reading it                                 | None                                       | Delivered as usual; the error is logged |

Filed means: stored in the folder `DMARC reports` of the receiving account (the `folder` key; created on first use),
marked read. It does not raise a notification, the account's Sieve script does not run, and no vacation reply is sent.
If spam classification would not deliver it to the inbox, it is delivered as classified and not read.

A report counts as authenticated when this server's `Authentication-Results` has a DKIM or DMARC pass.

## What is kept

For each report: the reporting organization, its report id and contact address, the period, the policy it saw
(`adkim`, `aspf`, `p`, `sp`, `pct`), and when it arrived. For each record: the source IP address (IPv4 or IPv6, as
text), the message count, the disposition, whether DKIM and SPF aligned, the policy override reason, the From and
envelope domains, and each DKIM and SPF result. The reports are not stored as files; the raw mail is in the folder.

Reports and failures older than `keep_days` (400 by default), counted from the end of the period a report covers, are
removed by the daily storage housekeeping job (`store.ini [gc] interval`). `haraka store gc` runs it now. Only the 1000
newest failures are kept.

Reports are kept in the SQL directory database. A directory that is LDAP only keeps none.

## Read the data

- `haraka dmarc summary example.com --days 30`: the totals, the share of aligned messages, the ten busiest sources and
  the reporters.
- `haraka dmarc import file.eml ...`: reads saved report mails into the database, for a domain that has reports on. It
  works while the global switch is off.
- `GET /api/v1/directory/domains/example.com/dmarc/summary`, `sources`, `reports` and `reports/:id`:
  the [directory API](../reference/auth-api.md#dmarc-reports) answers the operator and the domain's tenant admin.

A message is aligned when DKIM or SPF passed for a domain that matches the From domain
([RFC 7489 §3.1](https://www.rfc-editor.org/rfc/rfc7489#section-3.1)). Some reporters leave the results out; those
messages count as unknown and are left out of the aligned share.

## In the admin app

Operators and tenant admins find the setting on the domain page, in the card DMARC reports: the Process DMARC reports
switch, and a link to the reports of the domain. The card says so when the server's own switch is off.

The DMARC reports page of a domain (`#/domains/example.com/dmarc`) shows, for the last 7, 30 or 90 days:

- the tiles: messages, the shares aligned, DKIM aligned and SPF aligned, and the dispositions;
- the messages of each day as stacked bars, with the same numbers in a table;
- the sources, the busiest first; sort by a column, or show only the sources that failed;
- the reports, newest first; open one to read its rows.

While the switch is off the page says how to turn it on. While the switch is on and no report has arrived, it names the
`rua` address of the domain's DMARC record, read from the latest DNS check of the domain.

The dashboard shows a DMARC marker with the number of open alerts nobody acknowledged, when a domain reads reports. It
opens the page of the first domain with one.

## What it does not do

- Failure reports (`ruf`, RFC 6591) and TLS-RPT (RFC 8460) are not read.
- `rua` addresses at other domains' hosts are not followed. Only mail delivered here is read.
- Reports are not forwarded and no alert is sent.

The report parser is a port of John Levine's `dmarcagg.py`
([dmarcanal](https://github.com/jrlevine/dmarcanal), BSD-2-Clause; the notice is in `THIRD-PARTY-NOTICES.md` of
`haraka-suite`). It adds size limits and refuses XML that declares entities.
