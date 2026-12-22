import type { ServerResponse } from 'node:http';

export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function sendPage(
  response: ServerResponse,
  status: number,
  body: string,
  formAction: string,
  { nonce = '', wide = false } = {},
): void {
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
body{font:16px/1.5 system-ui,sans-serif;max-width:${wide ? '64rem' : '24rem'};margin:${wide ? '2rem' : '10vh'} auto;padding:0 1rem}
label{display:block;margin:.75rem 0;max-width:24rem}
input,select{box-sizing:border-box;padding:.5rem;font:inherit}
label input,label select{display:block;width:100%}
fieldset{max-width:24rem;box-sizing:border-box;border:1px solid #8886}
.check{margin:.25rem 0}
.check input{display:inline-block;width:auto;margin-right:.5rem}
button{padding:.5rem 1rem;font:inherit}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;vertical-align:top;padding:.5rem;border-bottom:1px solid #8886}
td form{display:flex;flex-wrap:wrap;gap:.5rem;margin-bottom:.5rem}
[role=alert],[role=status]{border-left:4px solid #c33;padding-left:.75rem}
[role=status]{border-color:#393}
</style></head><body><main>${body}</main></body></html>`);
}
