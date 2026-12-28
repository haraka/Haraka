import { type DisplayLocale, formatList, markup, PSEUDO_LOCALE } from 'haraka/i18n'
import { signInHint } from '../web/sign-in-hint.i18n.ts'
import { oauthPage } from './page.i18n.ts'

/** The authorization page (OAuth 2.1 §4.1.1): sign-in or consent, server-rendered, no external assets. */

const html = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

const STYLE = `body{font:16px/1.45 system-ui,sans-serif;background:#f4f5f7;color:#1d2330;margin:0}
main{max-width:26rem;margin:3rem auto;background:#fff;border-radius:12px;padding:2rem;box-shadow:0 2px 12px #0002}
h1{font-size:1.25rem;margin:0 0 1rem}label{display:block;margin:.6rem 0}input[type=text],input[type=password]{width:100%;padding:.55rem;box-sizing:border-box;border:1px solid #bbb;border-radius:6px}
ul{padding:0;list-style:none}li{margin:.4rem 0}.warn{color:#8a4b00}.err{color:#b00020}.row{display:flex;gap:.6rem;margin-top:1.2rem}
button{flex:1;padding:.65rem;border-radius:6px;border:0;font-size:1rem;cursor:pointer}.allow{background:#2457d6;color:#fff}.deny{background:#e4e6eb}
select{display:block;width:100%;margin:.3rem 0;padding:.5rem;border:1px solid #bbb;border-radius:6px;font:inherit}
small{color:#555}[hidden]{display:none}
.or{text-align:center;color:#555;margin:1rem 0 .6rem;font-size:.85rem}button.pk{width:100%;background:#e4e6eb}`

function shell(locale: DisplayLocale, title: string, nonce: string, body: string, script = ''): string {
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${html(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main>${body}</main>${
    script ? `<script nonce="${nonce}">${script}</script>` : ''
  }</body></html>`
}

/** No `form-action`: Chrome applies it to the redirect after the consent POST, and native apps redirect to their own schemes. */
export function pageHeaders(nonce: string, locale: DisplayLocale): Record<string, string> {
  return {
    'content-type': 'text/html; charset=utf-8',
    'content-language': locale === PSEUDO_LOCALE ? 'en' : locale,
    vary: 'Accept-Language',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    // same-origin: with no-referrer browsers send `Origin: null` on the consent form POST, which the origin check refuses
    'referrer-policy': 'same-origin',
    'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'`,
  }
}

/** `message` is already in `locale`. */
export function errorPage(nonce: string, locale: DisplayLocale, message: string): string {
  const say = oauthPage.in(locale)
  const heading = say.t('error.heading')
  return shell(locale, say.t('error.title'), nonce, `<h1>${html(heading)}</h1><p class="err">${html(message)}</p>`)
}

/** The messages come from the server render: the page has no catalog in the browser. */
const loginScript = (locale: DisplayLocale) => {
  const say = oauthPage.in(locale)
  const withHint = (message: string) =>
    say.t('login.error.withHint', { message, hint: signInHint.in(locale).t('hint') })
  const messages = {
    code: say.t('login.error.code'),
    tooMany: withHint(say.t('login.error.tooMany')),
    credentials: withHint(say.t('login.error.credentials')),
    passkey: say.t('login.error.passkey'),
    noPasskey: say.t('login.error.noPasskey'),
  }
  return `const f=document.getElementById('login'),m=document.getElementById('msg'),t=document.getElementById('totp'),s=${JSON.stringify(messages)};
f.addEventListener('submit',async e=>{e.preventDefault();m.textContent='';
const b={username:f.username.value,password:f.password.value};if(f.totp.value)b.totp=f.totp.value;
const r=await fetch('/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b),credentials:'same-origin'});
if(r.ok){location.reload();return}const p=await r.json().catch(()=>({}));
if(p.type==='totp-required'){t.hidden=false;f.totp.focus();m.textContent=s.code;return}
m.textContent=p.type==='too-many-attempts'?s.tooMany:s.credentials});
const k=document.getElementById('passkey');
if(window.PublicKeyCredential)document.getElementById('pk').hidden=false;
const d=x=>{x=x.replace(/-/g,'+').replace(/_/g,'/');return Uint8Array.from(atob(x.padEnd(Math.ceil(x.length/4)*4,'=')),c=>c.charCodeAt(0))},
q=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,''),
w=(a,b)=>fetch('/auth/webauthn/'+a,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b),credentials:'same-origin'});
k.addEventListener('click',async()=>{m.textContent='';k.disabled=true;try{
const n=f.username.value.trim(),o=await w('login/options',n?{username:n}:{});
if(!o.ok){m.textContent=o.status===429?s.tooMany:s.passkey;return}
const j=await o.json(),c=await navigator.credentials.get({publicKey:{...j,challenge:d(j.challenge),allowCredentials:j.allowCredentials.map(a=>({type:a.type,id:d(a.id)}))}});
if(!c){m.textContent=s.noPasskey;return}
const r={};for(const a of['clientDataJSON','authenticatorData','signature','userHandle'])if(c.response[a] instanceof ArrayBuffer)r[a]=q(c.response[a]);
const l=await w('login',{credential:{id:c.id,response:r}});
if(l.ok){location.reload();return}m.textContent=l.status===429?s.tooMany:s.passkey}
catch(x){m.textContent=x.message}finally{k.disabled=false}})`
}

export function loginPage(nonce: string, locale: DisplayLocale, clientName: string, siteName: string): string {
  const say = oauthPage.in(locale)
  const heading = say.t('login.heading', { site: siteName })
  return shell(
    locale,
    say.t('login.title'),
    nonce,
    `<h1>${html(heading)}</h1>
<p>${markup(say.parts('login.authorize'), { client: `<b>${html(clientName)}</b>` })}</p>
<form id="login"><label>${html(say.t('login.email'))}<input type="text" name="username" autocomplete="username" required></label>
<label>${html(say.t('login.password'))}<input type="password" name="password" autocomplete="current-password" required></label>
<label id="totp" hidden>${html(say.t('login.code'))}<input type="text" name="totp" inputmode="numeric" autocomplete="one-time-code"></label>
<p id="msg" class="err" role="alert"></p><div class="row"><button class="allow">${html(say.t('login.submit'))}</button></div>
<div id="pk" hidden><p class="or">${html(say.t('login.or'))}</p><button type="button" id="passkey" class="pk">${html(say.t('login.passkey'))}</button></div></form>`,
    loginScript(locale),
  )
}

/** How much history the consent page offers an application (`days` null: everything), 90 days preselected. */
export const HISTORY_CHOICES = [
  { value: '7', label: 'history.7', days: 7 },
  { value: '30', label: 'history.30', days: 30 },
  { value: '90', label: 'history.90', days: 90 },
  { value: '365', label: 'history.365', days: 365 },
  { value: 'all', label: 'history.all', days: null },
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

export function consentPage(nonce: string, locale: DisplayLocale, v: ConsentView): string {
  const say = oauthPage.in(locale)
  const heading = say.t('consent.heading', { client: v.clientName, resource: v.resourceName })
  const off = say.t('consent.scope.off')
  const scopes = v.scopes
    .map(
      (s) =>
        `<li><label><input type="checkbox" name="scope" value="${html(s.name)}" ${s.sensitive ? '' : 'checked'}> ${html(s.description)} <small>(${html(s.name)})</small>${
          s.sensitive ? ` <span class="warn">${html(off)}</span>` : ''
        }</label></li>`,
    )
    .join('')
  const choices = HISTORY_CHOICES.map(
    (c) =>
      `<option value="${c.value}"${c.value === DEFAULT_HISTORY ? ' selected' : ''}>${html(say.t(c.label))}</option>`,
  ).join('')
  const askHistory = say.t('consent.history.label')
  const historyHint = say.t('consent.history.hint')
  const history = v.history
    ? `<p><label>${html(askHistory)}<select name="history">${choices}</select></label>
<small>${html(historyHint)}</small></p>`
    : ''
  const unavailable = say.t('consent.dropped', { scopes: formatList(locale, v.dropped, 'unit') })
  const dropped = v.dropped.length ? `<p class="warn">${html(unavailable)}</p>` : ''
  const disconnect = say.t('consent.disconnect')
  const deny = say.t('consent.deny')
  const allow = say.t('consent.allow')
  return shell(
    locale,
    say.t('consent.title'),
    nonce,
    `<h1>${html(heading)}</h1>
<p>${markup(say.parts('consent.signedIn'), { user: `<b>${html(v.user)}</b>` })}
${markup(say.parts('consent.returns'), { host: `<b>${html(v.redirectHost)}</b>` })}${v.clientUri ? ` <small>${html(v.clientUri)}</small>` : ''}</p>
<form method="post" action="/oauth/authorize"><input type="hidden" name="pending" value="${html(v.pending)}">
<input type="hidden" name="csrf" value="${html(v.csrf)}"><ul>${scopes}</ul>${history}${dropped}<p><small>${html(disconnect)}</small></p>
<div class="row"><button class="deny" name="decision" value="deny">${html(deny)}</button><button class="allow" name="decision" value="allow">${html(allow)}</button></div></form>`,
  )
}
