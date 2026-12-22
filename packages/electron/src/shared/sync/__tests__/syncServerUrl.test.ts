// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { parseSyncServerUrl } from '../syncServerUrl';

describe('parseSyncServerUrl', () => {
  it.each([
    ['https://sync.example.com', 'https://sync.example.com', false],
    [' wss://Sync.Example.com:443/ ', 'https://sync.example.com', false],
    ['https://sync.example.com:8443', 'https://sync.example.com:8443', false],
    ['ws://localhost:8790', 'http://localhost:8790', true],
    ['http://127.0.0.1:8790', 'http://127.0.0.1:8790', true],
    ['http://10.0.0.5', 'http://10.0.0.5', true],
    ['http://172.31.0.1', 'http://172.31.0.1', true],
    ['http://192.168.1.10:8790', 'http://192.168.1.10:8790', true],
    ['http://169.254.3.4', 'http://169.254.3.4', true],
    ['http://team-server.local:8790', 'http://team-server.local:8790', true],
    ['http://[::1]:8790', 'http://[::1]:8790', true],
    ['http://[fd12::1]', 'http://[fd12::1]', true],
    ['http://[fe80::1]', 'http://[fe80::1]', true],
  ])('accepts %s', (input, origin, insecure) => {
    expect(parseSyncServerUrl(input)).toEqual({ ok: true, origin, insecure });
  });

  it.each([
    '',
    'sync.example.com',
    '192.168.1.10:8790',
    'was://sync.nimbalyst.com',
    'file:///etc/passwd',
    'https://user:secret@sync.example.com',
    'https://sync.example.com/base',
    'https://sync.example.com/?token=1',
    'https://sync.example.com/#x',
    // Plain http outside a private network, including names that only look private.
    'http://sync.example.com',
    'http://8.8.8.8',
    'http://172.32.0.1',
    'http://192.169.0.1',
    'http://10.0.0.5.example.com',
    'http://localhost.example.com',
    'http://fd12.example.com',
    'http://[2001:db8::1]',
  ])('rejects %j', (input) => {
    expect(parseSyncServerUrl(input).ok).toBe(false);
  });
});
