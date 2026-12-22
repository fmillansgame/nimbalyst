import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { escapeHtml, sendPage } from './page.ts';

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

export function sendLoginPage(
  response: ServerResponse,
  flow: { clientRedirect: string; state: string },
  previous: { error?: string; email?: string } = {},
): void {
  const hidden = `<input type="hidden" name="client_redirect" value="${escapeHtml(flow.clientRedirect)}">
<input type="hidden" name="state" value="${escapeHtml(flow.state)}">`;
  const email = `<label>Email<input name="email" type="email" autocomplete="username" required value="${escapeHtml(previous.email ?? '')}"></label>`;
  sendPage(response, previous.error ? 400 : 200, `<h1>Sign in</h1>
<p>Use the account that the person running this server gave you.</p>
${previous.error ? `<p role="alert">${escapeHtml(previous.error)}</p>` : ''}
<form method="post" action="/auth/login">${hidden}${email}
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<button>Sign in</button></form>`, "'self'");
}

/** Hand the session to the app in a form body, so no token ends up in a URL or in browser history. */
export function sendSignedInPage(response: ServerResponse, callback: URL, fields: Record<string, string>): void {
  const nonce = randomBytes(16).toString('base64');
  const inputs = Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join('');
  sendPage(response, 200, `<h1>Signed in</h1>
<form method="post" action="${escapeHtml(callback.toString())}">${inputs}<button>Return to Nimbalyst</button></form>
<script nonce="${nonce}">document.forms[0].submit()</script>`, callback.origin, { nonce });
}

export function sendInvalidFlowPage(response: ServerResponse): void {
  sendPage(response, 400, '<h1>Sign-in link not valid</h1><p>Start the sign-in again from Nimbalyst.</p>', "'none'");
}
