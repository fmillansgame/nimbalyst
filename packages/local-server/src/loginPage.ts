import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { MIN_PASSWORD_LENGTH } from './auth.ts';

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * Where the app waits for the sign-in result. Session tokens are posted there,
 * so nothing but the app's own loopback listener is accepted.
 */
export function parseAppCallback(clientRedirect: string | null, state: string | null): URL | null {
  if (!clientRedirect || !state || !URL.canParse(clientRedirect)) return null;
  const url = new URL(clientRedirect);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/auth/callback'
    || url.username || url.password) return null;
  const callback = new URL(`http://127.0.0.1:${url.port}/auth/callback`);
  callback.searchParams.set('state', state);
  return callback;
}

function sendPage(response: ServerResponse, status: number, body: string, formAction: string, nonce = ''): void {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; `
      + `frame-ancestors 'none'; base-uri 'none'${nonce ? `; script-src 'nonce-${nonce}'` : ''}`,
  });
  response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Nimbalyst local server</title>
<meta name="viewport" content="width=device-width">
<style>
:root{color-scheme:light dark}
body{font:16px/1.5 system-ui,sans-serif;max-width:24rem;margin:10vh auto;padding:0 1rem}
label{display:block;margin:.75rem 0}
input{display:block;width:100%;box-sizing:border-box;padding:.5rem;font:inherit}
button{padding:.5rem 1rem;font:inherit}
details{margin-top:2rem}
[role=alert]{border-left:4px solid #c33;padding-left:.75rem}
</style></head><body><main>${body}</main></body></html>`);
}

export function sendLoginPage(
  response: ServerResponse,
  flow: { clientRedirect: string; state: string },
  previous: { error?: string; email?: string; registering?: boolean } = {},
): void {
  const hidden = `<input type="hidden" name="client_redirect" value="${escapeHtml(flow.clientRedirect)}">
<input type="hidden" name="state" value="${escapeHtml(flow.state)}">`;
  const email = `<label>Email<input name="email" type="email" autocomplete="username" required value="${escapeHtml(previous.email ?? '')}"></label>`;
  sendPage(response, previous.error ? 400 : 200, `<h1>Sign in</h1>
<p>Accounts here exist only on this server.</p>
${previous.error ? `<p role="alert">${escapeHtml(previous.error)}</p>` : ''}
<form method="post" action="/auth/login">${hidden}${email}
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<button>Sign in</button></form>
<details${previous.registering ? ' open' : ''}><summary>Create an account</summary>
<form method="post" action="/auth/register">${hidden}${email}
<label>Password (at least ${MIN_PASSWORD_LENGTH} characters)<input name="password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required></label>
<label>Signup code<input name="code" autocomplete="off" required></label>
<button>Create account</button></form></details>`, "'self'");
}

/** Hand the session to the app in a form body, so no token ends up in a URL or in browser history. */
export function sendSignedInPage(response: ServerResponse, callback: URL, fields: Record<string, string>): void {
  const nonce = randomBytes(16).toString('base64');
  const inputs = Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join('');
  sendPage(response, 200, `<h1>Signed in</h1>
<form method="post" action="${escapeHtml(callback.toString())}">${inputs}<button>Return to Nimbalyst</button></form>
<script nonce="${nonce}">document.forms[0].submit()</script>`, callback.origin, nonce);
}

export function sendInvalidFlowPage(response: ServerResponse): void {
  sendPage(response, 400, '<h1>Sign-in link not valid</h1><p>Start the sign-in again from Nimbalyst.</p>', "'none'");
}
