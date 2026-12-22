/**
 * Canonical helpers for the collab sync server URLs.
 *
 * In dev mode, the user can point at a locally-running worker by setting
 * `sessionSync.environment = 'development'` in the app settings store; we
 * still default to production so a dev build that hasn't explicitly opted
 * in keeps talking to `sync.nimbalyst.com`.
 *
 * Past incident (NIM-639): `MainBodyDocService` carried its own copy of
 * this helper that keyed only on `process.env.NODE_ENV !== 'production'`
 * and unconditionally returned `ws://localhost:8790` in dev. Every shared
 * `tracker_create` with a description then looped on a localhost WS the
 * user wasn't running, burning retries forever. Anything that needs the
 * collab server URL in main MUST import from here -- do not re-derive.
 *
 * The persisted `sessionSync.serverUrl` is not trusted: a saved
 * `was://sync.nimbalyst.com` failed every session refresh with
 * ERR_UNKNOWN_URL_SCHEME while sync itself kept working on the derived URL.
 *
 * `sessionSync.customServerUrl` (a self-hosted server) wins over both, in
 * packaged builds too. If the stored value is invalid these throw: falling back
 * to the official server would send it another server's tokens.
 */

import { parseSyncServerUrl } from '../../shared/sync/syncServerUrl';
import { getSessionSyncConfig } from './store';

const PRODUCTION_WS_URL = 'wss://sync.nimbalyst.com';
const DEVELOPMENT_WS_URL = 'ws://localhost:8790';

const toHttpUrl = (wsUrl: string) => wsUrl.replace('wss://', 'https://').replace('ws://', 'http://');

function getDefaultWsUrl(): string {
  const isDev = process.env.NODE_ENV !== 'production';
  const env = isDev ? getSessionSyncConfig()?.environment : undefined;
  return env === 'development' ? DEVELOPMENT_WS_URL : PRODUCTION_WS_URL;
}

export function getCollabSyncWsUrl(): string {
  const custom = getSessionSyncConfig()?.customServerUrl;
  if (!custom) return getDefaultWsUrl();
  const parsed = parseSyncServerUrl(custom);
  if (!parsed.ok) throw new Error(`The configured sync server address is invalid: ${parsed.error}`);
  return parsed.origin.replace('https://', 'wss://').replace('http://', 'ws://');
}

export function getCollabSyncHttpUrl(): string {
  return toHttpUrl(getCollabSyncWsUrl());
}

/** The server used when no custom one is configured. */
export function getDefaultSyncHttpUrl(): string {
  return toHttpUrl(getDefaultWsUrl());
}
