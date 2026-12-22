import type { SessionSyncConfig } from '../../utils/store';
import { parseSyncServerUrl } from '../../../shared/sync/syncServerUrl';
import type { CollabOfflineAccountPurgeResult } from '../CollabOfflineAccountLifecycle';
import { persistActivePersonalSyncProfile } from '../PersonalSyncProfiles';

export type SetCustomSyncServerResult =
  | { success: true; changed: boolean }
  | { success: false; error: string }
  | { success: false; requiresOfflinePurgeConfirmation: true; pendingDocumentCount: number };

export interface CustomSyncServerDeps {
  getConfig(): SessionSyncConfig | undefined;
  setConfig(config: SessionSyncConfig): void;
  /** The server in use now. Throws when the stored custom address is invalid. */
  getCurrentServer(): string;
  /** The server used when no custom address is stored. */
  getDefaultServer(): string;
  purgeOfflineData(options: { force: boolean }): Promise<CollabOfflineAccountPurgeResult>;
  signOut(): Promise<void>;
  reinitializeSync(): Promise<void>;
  onConfigChanged(config: SessionSyncConfig): void;
  warn(message: string, error: unknown): void;
}

/**
 * Point the app at another sync server (`null` = the default one).
 *
 * Every account is signed out before the address is stored: a session token
 * belongs to the server that issued it and must never be sent to another one.
 * Personal sync is left off with no project selected, because the next account
 * is a new one on that server. Until the sign-out nothing has changed, so a
 * refused or failed purge of offline work leaves the current server in use.
 */
export async function setCustomSyncServer(
  deps: CustomSyncServerDeps,
  input: string | null,
  forceOfflinePurge = false,
): Promise<SetCustomSyncServerResult> {
  let customServerUrl: string | undefined;
  if (input !== null) {
    const parsed = parseSyncServerUrl(input);
    if (!parsed.ok) return { success: false, error: parsed.error };
    if (parsed.origin !== deps.getDefaultServer()) customServerUrl = parsed.origin;
  }

  let current: string | null = null;
  try {
    current = deps.getCurrentServer();
  } catch {
    // An invalid stored address: any choice replaces it.
  }
  if (current === (customServerUrl ?? deps.getDefaultServer())) return { success: true, changed: false };

  let purge: CollabOfflineAccountPurgeResult;
  try {
    purge = await deps.purgeOfflineData({ force: forceOfflinePurge });
  } catch (error) {
    deps.warn('[sync] Offline data could not be cleared; keeping the current sync server', error);
    return { success: false, error: 'Offline team data could not be cleared, so the server was not changed. Restart Nimbalyst and try again.' };
  }
  if (!purge.purged) {
    return { success: false, requiresOfflinePurgeConfirmation: true, pendingDocumentCount: purge.pendingDocumentCount };
  }

  await deps.signOut();

  // The profile keeps this account's project selection for a later return to its server.
  const stored = persistActivePersonalSyncProfile(deps.getConfig() ?? { enabled: false, serverUrl: '' });
  const next: SessionSyncConfig = {
    ...stored,
    enabled: false,
    enabledProjects: [],
    docSyncEnabledProjects: [],
    customServerUrl,
  };
  for (const key of ['projectMode', 'excludedProjects', 'personalOrgId', 'personalUserId'] as const) delete next[key];
  if (!customServerUrl) delete next.customServerUrl;
  deps.setConfig(next);
  deps.onConfigChanged(next);

  try {
    await deps.reinitializeSync();
  } catch (error) {
    deps.warn('[sync] Failed to restart sync after changing the server', error);
  }
  return { success: true, changed: true };
}

export type TestSyncServerResult = { success: true } | { success: false; error: string };

/** Reach `/health` on an address that is not in use yet, so no credential of any kind goes with it. */
export async function testSyncServer(
  input: string,
  fetchFn: (url: string, init: RequestInit) => Promise<Pick<Response, 'ok' | 'status'>>,
): Promise<TestSyncServerResult> {
  const parsed = parseSyncServerUrl(input);
  if (!parsed.ok) return { success: false, error: parsed.error };
  try {
    const response = await fetchFn(`${parsed.origin}/health`, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    return response.ok ? { success: true } : { success: false, error: `Server returned ${response.status}` };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Connection failed' };
  }
}
