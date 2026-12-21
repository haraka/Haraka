import { SIGN_IN_HINT } from '../web/sign-in-hint.ts'

/** The authorization page (OAuth 2.1 §4.1.1): sign-in or consent, server-rendered, no external assets. */

const html = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

const STYLE = `body{font:16px/1.45 system-ui,sans-serif;background:#f4f5f7;color:#1d2330;margin:0}
main{max-width:26rem;margin:3rem auto;background:#fff;border-radius:12px;padding:2rem;box-shadow:0 2px 12px #0002}
h1{font-size:1.25rem;margin:0 0 1rem}label{display:block;margin:.6rem 0}input[type=text],input[type=password]{width:100%;padding:.55rem;box-sizing:border-box;border:1px solid #bbb;border-radius:6px}
ul{padding:0;list-style:none}li{margin:.4rem 0}.warn{color:#8a4b00}.err{color:#b00020}.row{display:flex;gap:.6rem;margin-top:1.2rem}
button{flex:1;padding:.65rem;border-radius:6px;border:0;font-size:1rem;cursor:pointer}.allow{background:#2457d6;color:#fff}.deny{background:#e4e6eb}
select{display:block;width:100%;margin:.3rem 0;padding:.5rem;border:1px solid #bbb;border-radius:6px;font:inherit}
small{color:#555}[hidden]{display:none}`

function shell(title: string, nonce: string, body: string, script = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${html(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main>${body}</main>${
    script ? `<script nonce="${nonce}">${script}</script>` : ''
  }</body></html>`
}

/** No `form-action`: Chrome applies it to the redirect after the consent POST, and native apps redirect to their own schemes. */
export function pageHeaders(nonce: string): Record<string, string> {
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    // same-origin: with no-referrer browsers send `Origin: null` on the consent form POST, which the origin check refuses
    'referrer-policy': 'same-origin',
    'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'`,
  }
}

export function errorPage(nonce: string, message: string): string {
  return shell(
    'Authorization failed',
    nonce,
    `<h1>Cannot authorize this application</h1><p class="err">${html(message)}</p>`,
  )
}

const LOGIN_SCRIPT = `const f=document.getElementById('login'),m=document.getElementById('msg'),t=document.getElementById('totp');
f.addEventListener('submit',async e=>{e.preventDefault();m.textContent='';
const b={username:f.username.value,password:f.password.value};if(f.totp.value)b.totp=f.totp.value;
const r=await fetch('/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b),credentials:'same-origin'});
if(r.ok){location.reload();return}const p=await r.json().catch(()=>({}));
if(p.type==='totp-required'){t.hidden=false;f.totp.focus();m.textContent='Enter the code from your authenticator app.';return}
m.textContent=(p.type==='too-many-attempts'?'Too many attempts; try again later.':'Wrong username or password.')+' '+${JSON.stringify(SIGN_IN_HINT)}})`

export function loginPage(nonce: string, clientName: string, siteName: string): string {
  return shell(
    'Sign in',
    nonce,
    `<h1>Sign in to ${html(siteName)}</h1>
<p>to authorize <b>${html(clientName)}</b>.</p>
<form id="login"><label>Email address<input type="text" name="username" autocomplete="username" required></label>
<label>Password<input type="password" name="password" autocomplete="current-password" required></label>
<label id="totp" hidden>Code<input type="text" name="totp" inputmode="numeric" autocomplete="one-time-code"></label>
<p id="msg" class="err" role="alert"></p><div class="row"><button class="allow">Sign in</button></div></form>`,
    LOGIN_SCRIPT,
  )
}

/** How much history the consent page offers an application (`days` null: everything), 90 days preselected. */
export const HISTORY_CHOICES = [
  { value: '7', label: 'Last 7 days', days: 7 },
  { value: '30', label: 'Last 30 days', days: 30 },
  { value: '90', label: 'Last 90 days', days: 90 },
  { value: '365', label: 'Last year', days: 365 },
  { value: 'all', label: 'Everything', days: null },
] as const

const DEFAULT_HISTORY = '90'

export interface ConsentView {
  readonly clientName: string
  readonly clientUri: string | null
  readonly redirectHost: string
  readonly user: string
  /** What the page calls the resource: this server on the request's host, else the resource's own name. */
  readonly resourceName: string
  readonly scopes: readonly { readonly name: string; readonly description: string; readonly sensitive: boolean }[]
  readonly dropped: readonly string[]
  /** Ask how much mail history the application may see. */
  readonly history: boolean
  readonly pending: string
  readonly csrf: string
}

export function consentPage(nonce: string, v: ConsentView): string {
  const scopes = v.scopes
    .map(
      (s) =>
        `<li><label><input type="checkbox" name="scope" value="${html(s.name)}" ${s.sensitive ? '' : 'checked'}> ${html(s.description)} <small>(${html(s.name)})</small>${
          s.sensitive ? ' <span class="warn">— off unless you tick it</span>' : ''
        }</label></li>`,
    )
    .join('')
  const history = v.history
    ? `<p><label>How much history can it see?<select name="history">${HISTORY_CHOICES.map(
        (c) => `<option value="${c.value}"${c.value === DEFAULT_HISTORY ? ' selected' : ''}>${c.label}</option>`,
      ).join('')}</select></label>
<small>Mail by date received, files by date added or changed, events by end date.</small></p>`
    : ''
  return shell(
    'Authorize',
    nonce,
    `<h1>${html(v.clientName)} wants to use ${html(v.resourceName)}</h1>
<p>Signed in as <b>${html(v.user)}</b>. After you allow it, the application acts as you with the access ticked below.
It returns to <b>${html(v.redirectHost)}</b>.${v.clientUri ? ` <small>${html(v.clientUri)}</small>` : ''}</p>
<form method="post" action="/oauth/authorize"><input type="hidden" name="pending" value="${html(v.pending)}">
<input type="hidden" name="csrf" value="${html(v.csrf)}"><ul>${scopes}</ul>${history}${
      v.dropped.length ? `<p class="warn">Not available to you: ${html(v.dropped.join(', '))}</p>` : ''
    }<p><small>You can disconnect it at any time in your settings.</small></p>
<div class="row"><button class="deny" name="decision" value="deny">Deny</button><button class="allow" name="decision" value="allow">Allow</button></div></form>`,
  )
}
