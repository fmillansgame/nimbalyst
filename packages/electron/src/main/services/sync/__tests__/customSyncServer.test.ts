// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { SessionSyncConfig } from '../../../utils/store';
import { setCustomSyncServer, testSyncServer, type CustomSyncServerDeps } from '../customSyncServer';

const OFFICIAL = 'https://sync.nimbalyst.com';
const LOCAL = 'http://192.168.1.10:8790';

function setup(config: Partial<SessionSyncConfig> = {}, overrides: Partial<CustomSyncServerDeps> = {}) {
  const calls: string[] = [];
  let stored: SessionSyncConfig = {
    enabled: true,
    serverUrl: '',
    projectMode: 'all',
    excludedProjects: ['/private'],
    enabledProjects: ['/a'],
    personalOrgId: 'org-1',
    personalUserId: 'member-1' as SessionSyncConfig['personalUserId'],
    idleTimeoutMinutes: 7,
    ...config,
  };
  const initial = structuredClone(stored);
  const deps: CustomSyncServerDeps = {
    getConfig: () => stored,
    setConfig: next => { calls.push('save'); stored = next; },
    getCurrentServer: () => stored.customServerUrl ?? OFFICIAL,
    getDefaultServer: () => OFFICIAL,
    purgeOfflineData: async () => { calls.push('purge'); return { purged: true, pendingDocumentCount: 0 }; },
    signOut: async () => { calls.push('signOut'); },
    reinitializeSync: async () => { calls.push('reinitialize'); },
    onConfigChanged: vi.fn(),
    warn: vi.fn(),
    ...overrides,
  };
  return { deps, calls, initial, stored: () => stored };
}

describe('setCustomSyncServer', () => {
  it('signs out before the new address is stored, then restarts sync', async () => {
    const t = setup();
    await expect(setCustomSyncServer(t.deps, `${LOCAL}/`)).resolves.toEqual({ success: true, changed: true });
    expect(t.calls).toEqual(['purge', 'signOut', 'save', 'reinitialize']);
    expect(t.stored().customServerUrl).toBe(LOCAL);
  });

  it('carries no identity or project selection to the new server, but keeps the old profile', async () => {
    const t = setup();
    await setCustomSyncServer(t.deps, LOCAL);
    const next = t.stored();
    expect(next).toMatchObject({ enabled: false, enabledProjects: [], docSyncEnabledProjects: [], idleTimeoutMinutes: 7 });
    for (const key of ['personalOrgId', 'personalUserId', 'projectMode', 'excludedProjects']) expect(next).not.toHaveProperty(key);
    expect(next.personalSyncProfiles?.['org-1']).toMatchObject({ projectMode: 'all', excludedProjects: ['/private'] });
    expect(t.deps.onConfigChanged).toHaveBeenCalledWith(next);
  });

  it('returns to the default server', async () => {
    const t = setup({ customServerUrl: LOCAL });
    await setCustomSyncServer(t.deps, null);
    expect(t.calls).toContain('signOut');
    expect(t.stored()).not.toHaveProperty('customServerUrl');
  });

  it.each([
    ['the same custom server', { customServerUrl: LOCAL }, 'ws://192.168.1.10:8790/'],
    ['the default server typed as an address', {}, 'wss://sync.nimbalyst.com'],
    ['the default server again', {}, null],
  ])('does not sign out for %s', async (_name, config, input) => {
    const t = setup(config);
    await expect(setCustomSyncServer(t.deps, input)).resolves.toEqual({ success: true, changed: false });
    expect(t.calls).toEqual([]);
  });

  it('can replace a stored address that is invalid', async () => {
    const t = setup({}, { getCurrentServer: () => { throw new Error('invalid'); } });
    await setCustomSyncServer(t.deps, null);
    expect(t.calls).toEqual(['purge', 'signOut', 'save', 'reinitialize']);
  });

  it.each([
    ['the address is invalid', 'http://sync.example.com', {}],
    ['unsynced work needs a confirmation', LOCAL, { purgeOfflineData: async () => ({ purged: false, pendingDocumentCount: 2 }) }],
    ['the offline purge fails', LOCAL, { purgeOfflineData: async () => { throw new Error('database closed'); } }],
    ['the sign-out fails', LOCAL, { signOut: async () => { throw new Error('nope'); } }],
  ])('changes nothing when %s', async (_name, input, overrides) => {
    const t = setup({}, overrides);
    const result = await setCustomSyncServer(t.deps, input).catch(() => ({ success: false }));
    expect(result.success).toBe(false);
    expect(t.calls.filter(call => call !== 'purge')).toEqual([]);
    expect(t.stored()).toEqual(t.initial);
  });
});

describe('testSyncServer', () => {
  it('sends no credential and follows no redirect', async () => {
    const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => ({ ok: true, status: 200 }));
    await expect(testSyncServer(`${LOCAL}/`, fetchFn)).resolves.toEqual({ success: true });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(`${LOCAL}/health`);
    expect(init.headers).toBeUndefined();
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
  });

  it('contacts nothing for a refused address', async () => {
    const fetchFn = vi.fn();
    expect((await testSyncServer('http://sync.example.com', fetchFn)).success).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
