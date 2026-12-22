// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => ({ config: undefined as Record<string, unknown> | undefined }));
vi.mock('../store', () => ({ getSessionSyncConfig: () => stored.config }));

import { getCollabSyncHttpUrl, getCollabSyncWsUrl } from '../collabSyncUrl';

const PRODUCTION = ['wss://sync.nimbalyst.com', 'https://sync.nimbalyst.com'];
const LOCAL_WORKER = ['ws://localhost:8790', 'http://localhost:8790'];
const urls = () => [getCollabSyncWsUrl(), getCollabSyncHttpUrl()];

beforeEach(() => { stored.config = undefined; });
afterEach(() => { vi.unstubAllEnvs(); });

describe('collab sync server URL', () => {
  it('uses production in a dev build until the local worker is chosen', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(urls()).toEqual(PRODUCTION);

    stored.config = { environment: 'development' };
    expect(urls()).toEqual(LOCAL_WORKER);
  });

  it('ignores the development environment in a production build', () => {
    vi.stubEnv('NODE_ENV', 'production');
    stored.config = { environment: 'development' };
    expect(urls()).toEqual(PRODUCTION);
  });

  it.each(['development', 'production'])('uses a self-hosted server in a %s build, whatever the environment', (mode) => {
    vi.stubEnv('NODE_ENV', mode);
    stored.config = { environment: 'development', customServerUrl: 'http://192.168.1.10:8790' };
    expect(urls()).toEqual(['ws://192.168.1.10:8790', 'http://192.168.1.10:8790']);
    stored.config = { customServerUrl: 'https://sync.example.com' };
    expect(urls()).toEqual(['wss://sync.example.com', 'https://sync.example.com']);
  });

  it('refuses to fall back to another server when the stored address is invalid', () => {
    stored.config = { customServerUrl: 'http://sync.example.com' };
    expect(getCollabSyncWsUrl).toThrow('invalid');
    expect(getCollabSyncHttpUrl).toThrow('invalid');
  });

  it('never uses the persisted serverUrl, which can be stale or malformed', () => {
    vi.stubEnv('NODE_ENV', 'development');
    stored.config = { serverUrl: 'was://sync.nimbalyst.com' };
    expect(urls()).toEqual(PRODUCTION);
  });
});
