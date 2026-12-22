/**
 * The address of a self-hosted sync server, as typed in Settings and as stored
 * in `sessionSync.customServerUrl`. Both processes use this one rule.
 */

export type SyncServerUrlResult =
  | { ok: true; /** http(s) origin, no trailing slash. */ origin: string; insecure: boolean }
  | { ok: false; error: string };

function isPrivateIPv4(host: string): boolean {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** `hostname` as the URL parser returns it: lower case, numeric IPv4 forms normalized, IPv6 in brackets. */
function isPrivateNetworkHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.local')) return true;
  if (hostname.startsWith('[')) {
    const address = hostname.slice(1, -1);
    // Loopback, unique local (fc00::/7) and link-local (fe80::/10).
    return address === '::1' || /^f[cd][0-9a-f]{2}:/.test(address) || /^fe[89ab][0-9a-f]:/.test(address);
  }
  return isPrivateIPv4(hostname);
}

export function parseSyncServerUrl(input: string): SyncServerUrlResult {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return { ok: false, error: 'Enter a full address, for example https://sync.example.com or http://192.168.1.10:8790' };
  }
  const secure = url.protocol === 'https:' || url.protocol === 'wss:';
  if (!secure && url.protocol !== 'http:' && url.protocol !== 'ws:') {
    return { ok: false, error: 'The address must start with https:// or http://' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'The address must not contain a user name or password' };
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    return { ok: false, error: 'Enter only the server address, without a path' };
  }
  if (!secure && !isPrivateNetworkHost(url.hostname)) {
    return { ok: false, error: 'http:// is only allowed for a server on your own network. Use https:// for this address' };
  }
  // Re-parsed under http(s) so a default port (wss://host:443) is dropped the same way.
  const origin = new URL(`${secure ? 'https' : 'http'}://${url.host}`).origin;
  return { ok: true, origin, insecure: !secure };
}
