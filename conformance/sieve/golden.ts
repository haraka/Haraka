// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Sieve scripts write variables as ${name}
/**
 * Golden Sieve cases taken from the examples in the RFCs (each case names its section). A case runs `script` against
 * `message` (header lines, an empty line, body lines) and expects the actions in the compact form of
 * `summarise()`, or a compile or runtime error. No test suite of another implementation was used.
 */

export interface GoldenCase {
  readonly name: string
  readonly source: string
  readonly script: string
  readonly message?: readonly string[]
  readonly envelope?: { readonly from: string; readonly to: string; readonly auth?: string }
  readonly spam?: number | null
  readonly virus?: number
  readonly now?: string
  readonly expect: readonly string[] | { readonly error: 'compile' | 'runtime'; readonly match?: string }
}

export const ACME_MESSAGE = [
  'Date: Tue, 1 Apr 1997 09:06:31 -0800 (PST)',
  'From: coyote@desert.example.org',
  'To: roadrunner@acme.example.com',
  'Subject: I have a present for you',
  'X-Caffeine: C8H10N4O2',
  'Message-ID: <present@desert.example.org>',
  '',
  "Look, I'm sorry about the whole anvil thing, and I really",
  "didn't mean to try and drop it on you from the top of the",
  'cliff.  I want to try to make it up to you.',
  '',
]

export const ACME_ENVELOPE = { from: 'coyote@desert.example.org', to: 'roadrunner@acme.example.com' }

const EXTENDED_5228_9 = `#
# Example Sieve Filter
# Declare any optional features or extension used by the script
#
require ["fileinto"];

if header :is "Sender" "owner-ietf-mta-filters@imc.org"
        {
        fileinto "filter";  # move to "filter" mailbox
        }
elsif address :DOMAIN :is ["From", "To"] "example.com"
        {
        keep;               # keep in "In" mailbox
        }
elsif anyof (NOT address :all :contains
               ["To", "Cc", "Bcc"] "me@example.com",
             header :matches "subject"
               ["*make*money*fast*", "*university*dipl*mas*"])
        {
        fileinto "spam";   # move to "spam" mailbox
        }
else
        {
        fileinto "personal";
        }
`

const BODY_5173 = [
  'From: Whomever',
  'To: Someone',
  'Date: Wed, 2 Apr 2008 10:00:00 +0000',
  'Subject: whatever',
  'Content-Type: multipart/mixed; boundary=outer',
  '',
  'This is a multi-part message in MIME format.',
  '',
  '--outer',
  'Content-Type: multipart/alternative; boundary=inner',
  '',
  'This is a nested multi-part message in MIME format.',
  '',
  '--inner',
  'Content-Type: text/plain; charset="us-ascii"',
  '',
  'Hello',
  '',
  '--inner',
  'Content-Type: text/html; charset="us-ascii"',
  '',
  '<html><body>Hello</body></html>',
  '',
  '--inner--',
  '',
  'This is the end of the inner MIME multipart.',
  '',
  '--outer',
  'Content-Type: message/rfc822',
  '',
  'From: Someone Else',
  'Subject: hello request',
  '',
  'Please say Hello',
  '',
  '--outer--',
  '',
  'This is the end of the outer MIME multipart.',
  '',
]

const list = (subject: string, extra: readonly string[] = []) => [
  'From: someone@example.net',
  'To: me@example.com',
  `Subject: ${subject}`,
  ...extra,
  '',
  'body',
  '',
]

export const GOLDEN: readonly GoldenCase[] = [
  // RFC 5228
  { name: 'empty script keeps', source: 'RFC 5228 §2.10.2', script: '', expect: ['keep(implicit)'] },
  {
    name: 'discard cancels the implicit keep',
    source: 'RFC 5228 §4.4',
    script: 'if header :contains ["from"] ["idiot@example.com"] { discard; }',
    message: list('x', ['Cc: x']).map((l) => (l.startsWith('From') ? 'From: idiot@example.com' : l)),
    expect: ['discard'],
  },
  {
    name: 'X-Caffeine :is ""',
    source: 'RFC 5228 §5.7',
    script: 'if header :is ["X-Caffeine"] [""] { discard; }',
    expect: ['keep(implicit)'],
  },
  {
    name: 'X-Caffeine :contains ""',
    source: 'RFC 5228 §5.7',
    script: 'if header :contains ["X-Caffeine"] [""] { discard; }',
    expect: ['discard'],
  },
  {
    name: 'absent header matches no key',
    source: 'RFC 5228 §5.7',
    script: 'if header :contains "X-Missing" "" { discard; }',
    expect: ['keep(implicit)'],
  },
  {
    name: 'exists needs every header',
    source: 'RFC 5228 §5.5',
    script: 'if exists ["From","Date"] { fileinto "a"; } if exists ["From","X-None"] { fileinto "b"; }',
    expect: { error: 'compile', match: 'fileinto needs require' },
  },
  {
    name: 'exists',
    source: 'RFC 5228 §5.5',
    script:
      'require "fileinto"; if exists ["From","Date"] { fileinto "a"; } if exists ["From","X-None"] { fileinto "b"; }',
    expect: ['fileinto:a'],
  },
  {
    name: 'not header :matches "Cc" "?*"',
    source: 'RFC 5228 §5.7',
    script: 'if not header :matches "Cc" "?*" { discard; }',
    expect: ['discard'],
  },
  {
    name: 'size :over and :under',
    source: 'RFC 5228 §5.9',
    script: 'require "fileinto"; if size :under 1K { fileinto "small"; } if size :over 100K { fileinto "big"; }',
    expect: ['fileinto:small'],
  },
  {
    name: 'allof / anyof',
    source: 'RFC 5228 §5.2-5.3',
    script:
      'require "fileinto"; if allof (true, false) { fileinto "a"; } if anyof (false, true) { fileinto "b"; } if allof (true, true) { fileinto "c"; }',
    expect: ['fileinto:b', 'fileinto:c'],
  },
  {
    name: 'address :is :all',
    source: 'RFC 5228 §5.1',
    script: 'if address :is :all "from" "coyote@desert.example.org" { discard; }',
    expect: ['discard'],
  },
  {
    name: 'address :localpart and :domain',
    source: 'RFC 5228 §2.7.4',
    script:
      'require "fileinto"; if address :localpart "to" "roadrunner" { fileinto "l"; } if address :domain "to" "ACME.example.com" { fileinto "d"; }',
    expect: ['fileinto:l', 'fileinto:d'],
  },
  {
    name: 'address ignores non-address headers',
    source: 'RFC 5228 §5.1',
    script: 'if address :contains "subject" "present" { discard; }',
    expect: ['keep(implicit)'],
  },
  {
    name: 'envelope from with null reverse-path',
    source: 'RFC 5228 §5.4',
    script: 'require "envelope"; if envelope :localpart :is "from" "" { discard; }',
    envelope: { from: '', to: 'roadrunner@acme.example.com' },
    expect: ['discard'],
  },
  {
    name: 'envelope to :domain',
    source: 'RFC 5228 §5.4',
    script: 'require ["envelope", "fileinto"]; if envelope :domain :is "to" "acme.example.com" { fileinto "acme"; }',
    expect: ['fileinto:acme'],
  },
  {
    name: 'unknown envelope part is an error',
    source: 'RFC 5228 §5.4',
    script: 'require "envelope"; if envelope "x-mailer" "a" { stop; }',
    expect: { error: 'compile', match: 'unknown envelope part' },
  },
  { name: 'extended example: personal', source: 'RFC 5228 §9', script: EXTENDED_5228_9, expect: ['fileinto:spam'] },
  {
    name: 'extended example: list mail',
    source: 'RFC 5228 §9',
    script: EXTENDED_5228_9,
    message: list('x', ['Sender: owner-ietf-mta-filters@imc.org']),
    expect: ['fileinto:filter'],
  },
  {
    name: 'extended example: company mail',
    source: 'RFC 5228 §9',
    script: EXTENDED_5228_9,
    message: list('hello'),
    expect: ['keep'],
  },
  {
    name: 'extended example: other mail',
    source: 'RFC 5228 §9',
    script: EXTENDED_5228_9,
    message: ['From: a@other.example', 'To: me@example.com.au', 'Subject: hi', '', 'x', ''],
    expect: ['fileinto:personal'],
  },
  {
    name: 'stop ends the script with the implicit keep',
    source: 'RFC 5228 §3.3',
    script: 'stop; discard;',
    expect: ['keep(implicit)'],
  },
  {
    name: 'keep and fileinto INBOX are both reported',
    source: 'RFC 5228 §2.10.3',
    script: 'require "fileinto"; keep; fileinto "INBOX";',
    expect: ['keep', 'fileinto:INBOX'],
  },
  {
    name: 'redirect cancels the implicit keep',
    source: 'RFC 5228 §4.2',
    script: 'redirect "bart@example.com";',
    expect: ['redirect:bart@example.com'],
  },
  {
    name: 'require after a command',
    source: 'RFC 5228 §3.2',
    script: 'keep; require "fileinto";',
    expect: { error: 'compile', match: 'require must come before' },
  },
  {
    name: 'unsupported extension',
    source: 'RFC 5228 §3.2',
    script: 'require "x-no-such-thing";',
    expect: { error: 'compile', match: 'unsupported extension' },
  },
  {
    name: 'comparator i;ascii-numeric needs a require',
    source: 'RFC 5228 §2.7.3',
    script: 'if header :comparator "i;ascii-numeric" :is "x" "1" { stop; }',
    expect: { error: 'compile', match: 'needs require' },
  },
  {
    name: 'multi-line string with dot-stuffing',
    source: 'RFC 5228 §2.4.2',
    script: 'require "reject";\nreject text:\n..dotted\nline two\n.\n;',
    expect: ['reject:.dotted\r\nline two\r\n'],
  },
  {
    name: 'escapes in quoted strings',
    source: 'RFC 5228 §2.4.2',
    script: 'require "fileinto"; fileinto "a\\"b\\\\c\\d";',
    expect: ['fileinto:a"b\\cd'],
  },
  {
    name: 'encoded-character',
    source: 'RFC 5228 §2.4.2.4',
    script: 'require ["encoded-character", "fileinto"]; fileinto "${hex:40}x${unicode:72 6F 63 6B 20 1F3B8}";',
    expect: ['fileinto:@xrock 🎸'],
  },
  {
    name: 'matches wildcard escapes',
    source: 'RFC 5228 §2.7.1',
    script:
      'if header :matches "subject" "I have a present for you\\?" { discard; } if header :matches "subject" "* present ??? you" { keep; }',
    expect: ['keep'],
  },
  // RFC 5229 variables
  {
    name: 'match variables from :matches',
    source: 'RFC 5229 §3.2',
    script:
      'require ["fileinto", "variables"]; if header :matches "List-ID" "*<*@*" { fileinto "INBOX.lists.${2}"; stop; }',
    message: list('x', ['List-ID: Example list <listname@lists.example.org>']),
    expect: ['fileinto:INBOX.lists.listname'],
  },
  {
    name: 'non-greedy match variables',
    source: 'RFC 5229 §3.2',
    script:
      'require ["fileinto", "variables"]; if header :matches "Subject" "[*] *" { fileinto "INBOX.lists.${1}/${2}"; stop; }',
    message: list('[acme-users] [fwd] version 1.0 is out'),
    expect: ['fileinto:INBOX.lists.acme-users/[fwd] version 1.0 is out'],
  },
  {
    name: 'address :matches with adjacent stars',
    source: 'RFC 5229 §3.2',
    script:
      'require ["fileinto", "variables"]; if address :matches ["To", "Cc"] ["coyote@**.com", "wile@**.com"] { fileinto "INBOX.business.${2}[${1}]${0}"; stop; }',
    message: ['From: a@b.example', 'To: coyote@ACME.Example.COM', '', '', ''],
    expect: ['fileinto:INBOX.business.ACME.Example[]coyote@ACME.Example.COM'],
  },
  {
    name: 'short-circuit leaves match variables unset',
    source: 'RFC 5229 §3.2',
    script:
      'require ["fileinto", "variables"]; if anyof (true, address :domain :matches "To" "*.com") { fileinto "x${1}y"; }',
    expect: ['fileinto:xy'],
  },
  {
    name: 'set with modifiers',
    source: 'RFC 5229 §4.1',
    script:
      'require ["fileinto", "variables"]; set :upperfirst "a" "juMBlEd lETteRS"; set :length "b" "${a}"; set :lower :upperfirst "c" "juMBlEd lETteRS"; set :quotewildcard "d" "Rock*"; fileinto "${a}|${b}|${c}|${d}";',
    expect: ['fileinto:JuMBlEd lETteRS|15|Jumbled letters|Rock\\*'],
  },
  {
    name: 'variables are case-insensitive; unknown ones are empty',
    source: 'RFC 5229 §3',
    script: 'require ["fileinto", "variables"]; set "Honorific" "Mr"; fileinto "${HONORIFIC}.${missing}.";',
    expect: ['fileinto:Mr..'],
  },
  {
    name: 'backslash before variable expansion',
    source: 'RFC 5229 §3.1',
    script: 'require ["fileinto", "variables"]; set "foo" "F"; fileinto "${fo\\o}|\\\\${foo}|${fo\\\\o}";',
    expect: ['fileinto:F|\\F|${fo\\o}'],
  },
  {
    name: 'encoded characters before variables',
    source: 'RFC 5229 §3.1',
    script:
      'require ["encoded-character", "variables", "fileinto"]; set "name" "Ethelbert"; if header :contains "Subject" "dear${hex:20 24 7b 4e}ame}" { fileinto "yes"; }',
    message: list('Hello dear Ethelbert'),
    expect: ['fileinto:yes'],
  },
  {
    name: 'string test with :count',
    source: 'RFC 5229 §5',
    script:
      'require ["variables", "relational", "comparator-i;ascii-numeric", "fileinto"]; set "a" ""; set "b" "x"; if string :count "eq" :comparator "i;ascii-numeric" ["${a}", "${b}"] "1" { fileinto "one"; }',
    expect: ['fileinto:one'],
  },
  {
    name: 'set of a match variable is a syntax error',
    source: 'RFC 5229 §4',
    script: 'require "variables"; set "1" "x";',
    expect: { error: 'compile', match: 'bad variable name' },
  },
  {
    name: 'unknown namespace is an error',
    source: 'RFC 5229 §3',
    script: 'require ["variables", "fileinto"]; fileinto "${foo.bar}";',
    expect: { error: 'compile', match: 'namespace' },
  },
  // RFC 5231 relational
  {
    name: ':count of To addresses',
    source: 'RFC 5231 §9',
    script:
      'require ["relational", "comparator-i;ascii-numeric", "fileinto"]; if address :count "ge" :comparator "i;ascii-numeric" ["to", "cc"] ["3"] { fileinto "big"; }',
    message: ['To: a@x.example, b@x.example', 'Cc: c@x.example', 'From: z@y.example', '', '', ''],
    expect: ['fileinto:big'],
  },
  {
    name: ':value "gt" on a header',
    source: 'RFC 5231 §9',
    script:
      'require ["relational", "comparator-i;ascii-numeric", "fileinto"]; if header :value "gt" :comparator "i;ascii-numeric" ["x-priority"] ["3"] { fileinto "low"; }',
    message: list('x', ['X-Priority: 5']),
    expect: ['fileinto:low'],
  },
  {
    name: 'ascii-numeric: non-numeric is infinity',
    source: 'RFC 4790 §9.1',
    script:
      'require ["relational", "comparator-i;ascii-numeric", "fileinto"]; if header :value "gt" :comparator "i;ascii-numeric" "x-priority" "99999" { fileinto "inf"; }',
    message: list('x', ['X-Priority: high']),
    expect: ['fileinto:inf'],
  },
  {
    name: ':contains with i;ascii-numeric is refused',
    source: 'RFC 4790 §9.1',
    script: 'require "comparator-i;ascii-numeric"; if header :contains :comparator "i;ascii-numeric" "x" "1" { stop; }',
    expect: { error: 'compile', match: 'cannot do :contains' },
  },
  // RFC 5232 imap4flags
  {
    name: 'imap4flags extended example',
    source: 'RFC 5232 §9',
    script: `require ["fileinto", "imap4flags", "variables"];
if size :over 1 {
  addflag "MyFlags" "Big";
  if header :is "From" "boss@company.example.com" { addflag "MyFlags" "\\\\Flagged"; }
  fileinto :flags "\${MyFlags}" "Big messages";
}
if header :is "From" "grandma@example.net" { addflag "MyFlags" "\\\\Answered \\\\Flagged"; fileinto :flags "\${MyFlags}" "Grandma"; }
`,
    message: ['From: boss@company.example.com', '', 'x', ''],
    expect: ['fileinto:Big messages[Big \\Flagged]'],
  },
  {
    name: 'internal flags reach the implicit keep',
    source: 'RFC 5232 §5',
    script:
      'require "imap4flags"; addflag "\\\\Seen \\\\Flagged"; removeflag "\\\\flagged"; addflag "  $Label1   bad(flag \\\\Recent";',
    expect: ['keep(implicit)[\\Seen $Label1]'],
  },
  {
    name: 'hasflag',
    source: 'RFC 5232 §4',
    script:
      'require ["imap4flags", "variables", "fileinto"]; setflag "f" "A B"; if hasflag :is "f" "b" { fileinto "has"; } if hasflag "c" { fileinto "no"; }',
    expect: ['fileinto:has'],
  },
  // RFC 5233 subaddress
  {
    name: ':detail and :user',
    source: 'RFC 5233 §4',
    script:
      'require ["envelope", "subaddress", "fileinto"]; if envelope :detail "to" "mta-filters" { fileinto "inbox.ietf-mta-filters"; } if envelope :user "to" "ken" { fileinto "u"; }',
    envelope: { from: 'a@b.example', to: 'ken+mta-filters@example.org' },
    expect: ['fileinto:inbox.ietf-mta-filters', 'fileinto:u'],
  },
  {
    name: ':detail without a separator matches nothing, empty detail matches ""',
    source: 'RFC 5233 §4',
    script:
      'require ["envelope", "subaddress", "fileinto"]; if envelope :detail :matches "to" "*" { fileinto "none"; } if address :detail "to" "" { fileinto "empty"; }',
    envelope: { from: 'a@b.example', to: 'ken@example.org' },
    message: ['To: ken+@example.org', '', '', ''],
    expect: ['fileinto:empty'],
  },
  // RFC 5173 body
  {
    name: 'body :raw sees MIME headers',
    source: 'RFC 5173 §5.1',
    script: 'require "body"; if body :raw :contains "Content-Type: text/html" { discard; }',
    message: BODY_5173,
    expect: ['discard'],
  },
  {
    name: 'body :content "multipart" sees prologue and epilogue only',
    source: 'RFC 5173 §5.2',
    script:
      'require ["body", "fileinto"]; if body :content "multipart" :contains "MIME" { fileinto "a"; } if body :content "multipart" :contains "Hello" { fileinto "b"; }',
    message: BODY_5173,
    expect: ['fileinto:a'],
  },
  {
    name: 'body :content "text/html"',
    source: 'RFC 5173 §5.2',
    script: 'require ["body", "fileinto"]; if body :content "text/html" :contains "<body>Hello" { fileinto "html"; }',
    message: BODY_5173,
    expect: ['fileinto:html'],
  },
  {
    name: 'body :content "message/rfc822" sees the nested header',
    source: 'RFC 5173 §5.2',
    script:
      'require ["body", "fileinto"]; if body :content "message/rfc822" :contains "hello request" { fileinto "a"; } if body :content "message/rfc822" :contains "Please say" { fileinto "b"; }',
    message: BODY_5173,
    expect: ['fileinto:a'],
  },
  {
    name: 'body :text (the default) reads text parts',
    source: 'RFC 5173 §5.3',
    script:
      'require ["body", "fileinto"]; if body :contains "Please say Hello" { fileinto "t"; } if body :contains "<html>" { fileinto "h"; }',
    message: BODY_5173,
    expect: ['fileinto:t'],
  },
  {
    name: 'body decodes base64 and quoted-printable',
    source: 'RFC 5173 §5.2',
    script: 'require ["body", "fileinto"]; if body :content "text" :contains "café crème" { fileinto "yes"; }',
    message: [
      'Content-Type: multipart/mixed; boundary=b',
      '',
      '--b',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'caf=C3=A9 cr=',
      '=C3=A8me',
      '--b',
      'Content-Type: text/plain; charset=iso-8859-1',
      'Content-Transfer-Encoding: base64',
      '',
      'Y2Fm6Q==',
      '--b--',
      '',
    ],
    expect: ['fileinto:yes'],
  },
  // RFC 5230 vacation
  {
    name: 'vacation',
    source: 'RFC 5230 §4.8',
    script: `require "vacation";
vacation :days 23 :addresses ["tjs@example.edu", "ts4z@landru.example.edu"]
"I'm away until October 19.
If it's an emergency, call 911, I guess." ;`,
    expect: ["vacation:I'm away until October 19.\nIf it's an emergency, call 911, I guess.", 'keep(implicit)'],
  },
  {
    name: 'vacation with redirect',
    source: 'RFC 5230 §4.8',
    script: `require "vacation";
if header :contains "from" "boss@example.edu" { redirect "pleeb@isp.example.org"; }
else { vacation "Sorry, I'm away, I'll read your message when I get around to it."; }`,
    message: ['From: boss@example.edu', '', '', ''],
    expect: ['redirect:pleeb@isp.example.org'],
  },
  {
    name: 'two vacations are an error',
    source: 'RFC 5230 §4.7',
    script: 'require "vacation"; vacation "a"; vacation "b";',
    expect: { error: 'runtime', match: 'only one vacation' },
  },
  {
    name: 'vacation-seconds',
    source: 'RFC 6131 §2',
    script: 'require "vacation-seconds"; vacation :seconds 1800 "Back in a bit";',
    expect: ['vacation:Back in a bit', 'keep(implicit)'],
  },
  {
    name: ':seconds needs vacation-seconds',
    source: 'RFC 6131 §2',
    script: 'require "vacation"; vacation :seconds 1800 "x";',
    expect: { error: 'compile', match: 'vacation-seconds' },
  },
  // RFC 5429 reject
  {
    name: 'reject',
    source: 'RFC 5429 §2.2',
    script:
      'require ["reject"]; if size :over 1 { reject "I am not taking mail from you, and I don\'t want your birthday cake, either."; }',
    expect: ["reject:I am not taking mail from you, and I don't want your birthday cake, either."],
  },
  {
    name: 'ereject',
    source: 'RFC 5429 §2.1',
    script: 'require ["ereject"]; ereject "No thanks.";',
    expect: ['ereject:No thanks.'],
  },
  {
    name: 'reject with keep is a runtime error',
    source: 'RFC 5429 §2.4',
    script: 'require ["reject"]; keep; reject "no";',
    expect: { error: 'runtime', match: 'cannot be combined' },
  },
  // RFC 3894 copy
  {
    name: 'redirect :copy keeps the implicit keep',
    source: 'RFC 3894 §3',
    script: 'require ["copy"]; redirect :copy "sysadmin@example.com";',
    expect: ['redirect:sysadmin@example.com(copy)', 'keep(implicit)'],
  },
  {
    name: 'fileinto :copy',
    source: 'RFC 3894 §3',
    script: 'require ["copy", "fileinto"]; fileinto :copy "incoming";',
    expect: ['fileinto:incoming', 'keep(implicit)'],
  },
  // RFC 5260 date and index
  {
    name: 'date header parts',
    source: 'RFC 5260 §4',
    script:
      'require ["date", "relational", "fileinto"]; if date :value "ge" :originalzone "date" "hour" "09" { fileinto "late"; } if date :is :zone "+0000" "date" "time" "17:06:31" { fileinto "utc"; } if date :is :originalzone "date" "zone" "-0800" { fileinto "zone"; } if date :is "date" "weekday" "2" { fileinto "tue"; }',
    expect: ['fileinto:late', 'fileinto:utc', 'fileinto:zone', 'fileinto:tue'],
  },
  {
    name: 'currentdate',
    source: 'RFC 5260 §5',
    script:
      'require ["date", "relational", "fileinto"]; if allof (currentdate :value "ge" :zone "+0000" "date" "2007-06-30", currentdate :value "le" :zone "+0000" "date" "2007-07-07") { fileinto "vacation-week"; } if currentdate :zone "+0000" :is "julian" "54285" { fileinto "mjd"; }',
    now: '2007-07-04T12:00:00Z',
    expect: ['fileinto:vacation-week', 'fileinto:mjd'],
  },
  {
    name: 'currentdate iso8601 and std11',
    source: 'RFC 5260 §4.1',
    script:
      'require ["date", "variables", "fileinto"]; if currentdate :zone "+0130" :matches "iso8601" "*" { set "a" "${1}"; } if currentdate :zone "-0500" :matches "std11" "*" { fileinto "${a}|${1}"; }',
    now: '2007-07-04T12:00:00Z',
    expect: ['fileinto:2007-07-04T13:30:00+01:30|Wed, 4 Jul 2007 07:00:00 -0500'],
  },
  {
    name: 'date of a Received header',
    source: 'RFC 5260 §4',
    script:
      'require ["date", "index", "fileinto"]; if date :index 1 :last :zone "+0000" "received" "date" "1997-04-01" { fileinto "first-hop"; }',
    message: [
      'Received: from a by b; Wed, 2 Apr 1997 10:00:00 +0000',
      'Received: from c by d; Tue, 1 Apr 1997 23:00:00 +0000',
      'From: x@y.example',
      '',
      '',
      '',
    ],
    expect: ['fileinto:first-hop'],
  },
  {
    name: 'header :index :last',
    source: 'RFC 5260 §6',
    script:
      'require ["index", "fileinto"]; if header :index 2 :last :contains "x-hop" "second" { fileinto "a"; } if header :index 1 :contains "x-hop" "second" { fileinto "b"; }',
    message: ['X-Hop: first', 'X-Hop: second', 'X-Hop: third', '', '', ''],
    expect: ['fileinto:a'],
  },
  {
    name: ':last without :index',
    source: 'RFC 5260 §6',
    script: 'require "index"; if header :last "x" "y" { stop; }',
    expect: { error: 'compile', match: ':last needs :index' },
  },
  // RFC 5293 editheader (header state is checked in the unit tests)
  {
    name: 'addheader then test sees it',
    source: 'RFC 5293 §7',
    script:
      'require ["editheader", "fileinto"]; addheader "X-Hello" "World"; if header :contains "X-Hello" "World" { fileinto "international"; }',
    expect: ['fileinto:international'],
  },
  {
    name: 'Received cannot be deleted',
    source: 'RFC 5293 §6',
    script: 'require ["editheader", "fileinto"]; deleteheader "received"; if exists "received" { fileinto "still"; }',
    message: ['Received: from a by b; Wed, 2 Apr 1997 10:00:00 +0000', '', '', ''],
    expect: ['fileinto:still'],
  },
  {
    name: 'deleteheader :index counts before the value match',
    source: 'RFC 5293 §5',
    script:
      'require ["editheader", "fileinto", "variables"]; deleteheader :index 1 "X-Hello"; deleteheader :index 2 "X-Hello"; if header :matches "X-Hello" "*" { fileinto "${1}"; }',
    message: ['X-Hello: 1', 'X-Hello: 2', 'X-Hello: 3', '', '', ''],
    expect: ['fileinto:2'],
  },
  // RFC 5490 mailbox and RFC 8579 special-use
  {
    name: 'fileinto :create',
    source: 'RFC 5490 §3.2',
    script:
      'require ["fileinto", "reject", "mailbox"]; if mailboxexists "Partners" { fileinto :create "Partners"; } else { reject "x"; }',
    expect: ['fileinto:Partners'],
  },
  {
    name: 'specialuse_exists',
    source: 'RFC 8579 §4',
    script:
      'require ["special-use", "fileinto"]; if specialuse_exists "\\\\Junk" { fileinto :specialuse "\\\\Junk" "Spam"; }',
    expect: ['fileinto:Spam'],
  },
  // RFC 7352 duplicate
  {
    name: 'duplicate on first sight',
    source: 'RFC 7352 §3',
    script: 'require ["duplicate", "fileinto", "mailbox"]; if duplicate { fileinto :create "Trash/Duplicate"; }',
    expect: ['keep(implicit)'],
  },
  // RFC 5235 spamtest and virustest
  {
    name: 'spamtest unclassified',
    source: 'RFC 5235 §3.2.1',
    script:
      'require ["spamtest", "fileinto", "relational", "comparator-i;ascii-numeric"]; if spamtest :value "eq" :comparator "i;ascii-numeric" "0" { fileinto "INBOX.unclassified"; } elsif spamtest :value "ge" :comparator "i;ascii-numeric" "3" { fileinto "INBOX.spam-trap"; }',
    spam: null,
    expect: ['fileinto:INBOX.unclassified'],
  },
  {
    name: 'spamtest high score',
    source: 'RFC 5235 §3.2.1',
    script:
      'require ["spamtest", "fileinto", "relational", "comparator-i;ascii-numeric"]; if spamtest :value "eq" :comparator "i;ascii-numeric" "0" { fileinto "INBOX.unclassified"; } elsif spamtest :value "ge" :comparator "i;ascii-numeric" "3" { fileinto "INBOX.spam-trap"; }',
    spam: 80,
    expect: ['fileinto:INBOX.spam-trap'],
  },
  {
    name: 'spamtest :percent',
    source: 'RFC 5235 §3.2.2',
    script:
      'require ["spamtestplus", "fileinto", "relational", "comparator-i;ascii-numeric"]; if spamtest :value "gt" :comparator "i;ascii-numeric" :percent "50" { fileinto "spam"; }',
    spam: 51,
    expect: ['fileinto:spam'],
  },
  {
    name: 'virustest',
    source: 'RFC 5235 §3.3',
    script:
      'require ["virustest", "fileinto", "relational", "comparator-i;ascii-numeric"]; if virustest :value "eq" :comparator "i;ascii-numeric" "0" { fileinto "INBOX.unscanned"; } elsif virustest :value "ge" :comparator "i;ascii-numeric" "4" { discard; }',
    virus: 5,
    expect: ['discard'],
  },
  // draft-ietf-sieve-regex
  {
    name: ':regex with match variables',
    source: 'draft-ietf-sieve-regex §3',
    script:
      'require ["regex", "variables", "fileinto"]; if address :regex :comparator "i;ascii-casemap" "from" "^([a-z]+)@(.*)\\\\.example\\\\.org$" { fileinto "${2}/${1}"; }',
    expect: ['fileinto:desert/coyote'],
  },
  {
    name: 'bad regex is a compile error',
    source: 'draft-ietf-sieve-regex §4',
    script: 'require "regex"; if header :regex "subject" "(unclosed" { stop; }',
    expect: { error: 'compile', match: 'bad regular expression' },
  },
  {
    name: 'back-references are refused',
    source: 'draft-ietf-sieve-regex §3',
    script: 'require "regex"; if header :regex "subject" "(a)\\\\1" { stop; }',
    expect: { error: 'compile', match: 'bad regular expression' },
  },
  // RFC 5435 enotify
  {
    name: 'notify mailto',
    source: 'RFC 5435 §3.8',
    script:
      'require ["enotify", "variables"]; if header :contains "from" "coyote" { notify :importance "1" :message "This is probably very important" "mailto:alm@example.com"; }',
    expect: ['notify:mailto:alm@example.com', 'keep(implicit)'],
  },
  {
    name: 'valid_notify_method',
    source: 'RFC 5435 §5',
    script:
      'require ["enotify", "fileinto"]; if valid_notify_method "mailto:a@example.com" { fileinto "ok"; } if valid_notify_method "xmpp:a@example.com" { fileinto "xmpp"; }',
    expect: ['fileinto:ok'],
  },
  {
    name: 'encodeurl',
    source: 'RFC 5435 §6',
    script:
      'require ["enotify", "variables"]; set :encodeurl "body_param" "Make your own complex filter!"; notify "mailto:me@example.com?body=${body_param}";',
    expect: ['notify:mailto:me@example.com?body=Make%20your%20own%20complex%20filter%21', 'keep(implicit)'],
  },
  // RFC 5463 ihave
  {
    name: 'ihave',
    source: 'RFC 5463 §4',
    script:
      'require ["ihave"]; if ihave "xunknown" { xunknowncommand "a"; } elsif ihave "fileinto" { fileinto "known"; }',
    expect: ['fileinto:known'],
  },
  {
    name: 'error',
    source: 'RFC 5463 §5',
    script: 'require ["ihave"]; if not ihave "xunknown" { error "missing xunknown"; }',
    expect: { error: 'runtime', match: 'missing xunknown' },
  },
  // RFC 5183 environment
  {
    name: 'environment',
    source: 'RFC 5183 §4',
    script:
      'require ["environment", "fileinto"]; if environment :contains "item" "x" { stop; } if environment :is "phase" "during" { fileinto "during"; }',
    expect: ['fileinto:during'],
  },
]
