// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { TeamJwt, TeamMemberId } from '../../../collab-protocol/src/jwtScopes';
import { DocumentSyncProvider } from '../../../runtime/src/sync/DocumentSync';
import { TeamSyncProvider } from '../../../runtime/src/sync/TeamSync';
import { type LocalServer, startLocalServer } from '../server';

// The whole suite runs in parallel on a loaded machine, where one second is not enough.
const eventually = <T>(check: () => T, timeout = 10_000) => vi.waitFor(check, timeout);
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let dataDir: string;
let server: LocalServer;
let cleanups: Array<() => void>;

const start = () => startLocalServer({ dataDir, host: '127.0.0.1', port: 0 });
const base = () => `http://127.0.0.1:${server.port}`;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'nimbalyst-local-server-'));
  cleanups = [];
  server = await start();
});

afterEach(async () => {
  for (const cleanup of cleanups) cleanup();
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const CALLBACK = 'http://127.0.0.1:50123/auth/callback';
const PASSWORD = 'correct horse battery';

const submit = (path: string, fields: Record<string, string>) => fetch(`${base()}${path}`, {
  method: 'POST',
  body: new URLSearchParams({ client_redirect: CALLBACK, state: 'nonce', ...fields }),
});

function hiddenFields(html: string): Record<string, string> {
  return Object.fromEntries([...html.matchAll(/name="(\w+)" value="([^"]*)"/g)].map(([, name, value]) => [name, value]));
}

interface Account { email: string; token: string; jwt: string; personalOrgId: string }

async function register(email: string): Promise<Account> {
  await server.auth.createUser(email, PASSWORD);
  const response = await submit('/auth/login', { email, password: PASSWORD });
  expect(response.status).toBe(200);
  const fields = hiddenFields(await response.text());
  return { email, token: fields.session_token, jwt: fields.session_jwt, personalOrgId: fields.org_id };
}

async function api(method: string, path: string, jwt: string, body?: object) {
  const response = await fetch(`${base()}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() as any };
}

interface Member { jwt: TeamJwt; memberId: TeamMemberId; orgId: string }

async function enter(account: Account, orgId: string): Promise<Member> {
  const { status, data } = await api('POST', `/teams/${orgId}/switch`, account.jwt, { sessionToken: account.token });
  expect(status).toBe(200);
  return { jwt: data.sessionJwt, memberId: data.teamMemberId, orgId };
}

/** Alice owns an organization that Bob joined with `role`. */
async function teamOfTwo(role = 'member') {
  const alice = await register('alice@example.test');
  const bob = await register('bob@example.test');
  const { data: org } = await api('POST', '/teams', alice.jwt, { name: 'Studio' });
  const a = await enter(alice, org.orgId);
  expect((await api('POST', `/teams/${org.orgId}/invite`, a.jwt, { email: 'Bob@example.test', role })).status).toBe(200);
  return { alice, bob, a, b: await enter(bob, org.orgId), orgId: org.orgId as string };
}

async function openTeam(member: Member) {
  const provider = new TeamSyncProvider({
    serverUrl: base().replace('http', 'ws'),
    orgId: member.orgId,
    teamMemberId: member.memberId,
    getJwt: async () => member.jwt,
  });
  cleanups.push(() => provider.destroy());
  await provider.connect();
  await eventually(() => expect(provider.getStatus()).toBe('connected'));
  return provider;
}

async function openDocument(member: Member, documentId: string) {
  const ydoc = new Y.Doc();
  let empty: boolean | undefined;
  const provider = new DocumentSyncProvider({
    serverUrl: base().replace('http', 'ws'),
    orgId: member.orgId,
    documentId,
    ydoc,
    teamMemberId: member.memberId,
    getJwt: async () => member.jwt,
    onFirstSyncComplete: (isEmpty) => { empty = isEmpty; },
  });
  cleanups.push(() => provider.destroy());
  await provider.connect();
  await eventually(() => expect(empty).toBeDefined());
  return { provider, ydoc, text: ydoc.getText('body'), wasEmpty: empty };
}

function rawSocket(member: Member, room: string) {
  const socket = new WebSocket(`${base().replace('http', 'ws')}/sync/org:${member.orgId}:${room}?token=${member.jwt}`);
  const messages: any[] = [];
  let closeCode: number | undefined;
  socket.addEventListener('message', (event) => messages.push(JSON.parse(event.data)));
  socket.addEventListener('close', (event) => { closeCode = event.code; });
  cleanups.push(() => socket.close());
  return {
    messages,
    closeCode: () => closeCode,
    opened: new Promise<boolean>((resolve) => {
      socket.addEventListener('open', () => resolve(true));
      socket.addEventListener('error', () => resolve(false));
    }),
    send: (message: object) => socket.send(JSON.stringify(message)),
  };
}

function yUpdate(value: string): string {
  const doc = new Y.Doc();
  doc.getText('body').insert(0, value);
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
}

describe('sign-in', () => {
  it('hands tokens only to the app loopback listener', async () => {
    await register('a@example.test');
    for (const target of ['https://evil.test/auth/callback', 'http://127.0.0.1.evil.test:80/auth/callback',
      'http://localhost:50123/auth/callback', 'http://127.0.0.1:50123/other']) {
      const response = await submit('/auth/login', { email: 'a@example.test', password: PASSWORD, client_redirect: target });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain('session_token');
    }
  });

  it('accepts only the right password, and nobody can create their own account', async () => {
    await register('a@example.test');
    expect((await submit('/auth/login', { email: 'a@example.test', password: 'another password' })).status).toBe(400);
    expect((await submit('/auth/login', { email: 'A@example.test', password: PASSWORD })).status).toBe(200);
    expect((await submit('/auth/register', { email: 'b@example.test', password: PASSWORD })).status).toBe(404);
    expect((await submit('/auth/login', { email: 'b@example.test', password: PASSWORD })).status).toBe(400);
  });

  it('stops password guessing, even with the right password at the end', async () => {
    await register('a@example.test');
    for (let i = 0; i < 10; i++) await submit('/auth/login', { email: 'a@example.test', password: `guess ${i}` });
    const response = await submit('/auth/login', { email: 'a@example.test', password: PASSWORD });
    expect(await response.text()).toContain('Too many failed attempts');
  });

  it('keeps a session across a server restart, until the password is reset', async () => {
    const account = await register('a@example.test');
    const refresh = () => fetch(`${base()}/auth/refresh`, { method: 'POST', body: JSON.stringify({ session_token: account.token }) });
    await server.close();
    server = await start();
    const response = await refresh();
    expect(await response.json()).toMatchObject({ org_id: account.personalOrgId, email: 'a@example.test' });

    const password = await server.auth.resetPassword('a@example.test');
    expect((await refresh()).status).toBe(401);
    expect((await submit('/auth/login', { email: 'a@example.test', password: password! })).status).toBe(200);
  });

  it('rejects a token whose claims were edited', async () => {
    const { jwt } = await register('a@example.test');
    const [header, payload, signature] = jwt.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 9999 })).toString('base64url');
    expect((await api('GET', '/teams', jwt)).status).toBe(200);
    expect((await api('GET', '/teams', `${header}.${forged}.${signature}`)).status).toBe(401);
    const unsigned = Buffer.from('{"alg":"none"}').toString('base64url');
    expect((await api('GET', '/teams', `${unsigned}.${payload}.`)).status).toBe(401);
  });
});

describe('user administration', () => {
  async function openAdmin() {
    const signIn = await fetch(`${base()}/admin/login`, {
      method: 'POST', body: new URLSearchParams({ password: 'admin' }), redirect: 'manual',
    });
    expect(signIn.status).toBe(303);
    const cookie = signIn.headers.get('set-cookie')!.split(';')[0];
    return async (path: string, fields?: Record<string, string>) => {
      const response = await fetch(`${base()}/admin${path}`, {
        method: fields ? 'POST' : 'GET', headers: { cookie }, body: fields && new URLSearchParams(fields),
      });
      return { status: response.status, html: await response.text() };
    };
  }
  const userId = (html: string, email: string) => new RegExp(`<td>${email}</td>[^]*?name="user" value="([^"]+)"`).exec(html)![1];

  it('does nothing without the admin password', async () => {
    await register('a@example.test');
    const refused = await fetch(`${base()}/admin/login`, { method: 'POST', body: new URLSearchParams({ password: 'guess' }) });
    expect(refused.status).toBe(400);
    expect(refused.headers.get('set-cookie')).toBeNull();
    const page = await fetch(`${base()}/admin`, { headers: { cookie: 'nimbalyst_admin=guess' } });
    expect(page.status).toBe(401);
    expect(await page.text()).not.toContain('a@example.test');
    const add = await fetch(`${base()}/admin/users/add`, {
      method: 'POST', body: new URLSearchParams({ email: 'b@example.test', password: PASSWORD }),
    });
    expect(add.status).toBe(401);
    expect((await submit('/auth/login', { email: 'b@example.test', password: PASSWORD })).status).toBe(400);
  });

  it('adds a user who signs in and is already in the chosen organization', async () => {
    const alice = await register('alice@example.test');
    const { data: org } = await api('POST', '/teams', alice.jwt, { name: 'Studio' });
    const admin = await openAdmin();
    const add = { email: 'Bob@example.test', password: PASSWORD, organization: org.orgId, role: 'viewer' };
    expect((await admin('/users/add', { ...add, organization: 'unknown' })).status).toBe(404);
    expect((await admin('/users/add', { ...add, password: 'short' })).status).toBe(400);
    expect((await admin('/users/add', add)).status).toBe(200);
    expect((await admin('/users/add', add)).status).toBe(400);

    const fields = hiddenFields(await (await submit('/auth/login', { email: 'bob@example.test', password: PASSWORD })).text());
    expect((await api('GET', '/teams', fields.session_jwt)).data.teams).toMatchObject([
      { orgId: org.orgId, role: 'viewer', membershipType: 'active_member' },
    ]);
  });

  it('accepts a pending invitation when adding someone to an organization', async () => {
    const alice = await register('alice@example.test');
    const bob = await register('bob@example.test');
    const { data: org } = await api('POST', '/teams', alice.jwt, { name: 'Studio' });
    const a = await enter(alice, org.orgId);
    await api('POST', `/teams/${org.orgId}/invite`, a.jwt, { email: bob.email });
    const admin = await openAdmin();
    const add = { user: userId((await admin('')).html, bob.email), organization: org.orgId, role: 'admin' };
    expect((await admin('/users/organization', add)).status).toBe(200);
    expect((await admin('/users/organization', add)).status).toBe(409);
    expect((await api('GET', '/teams', bob.jwt)).data.teams).toMatchObject([{ role: 'admin', membershipType: 'active_member' }]);
  });

  it('replaces a password with a generated one and ends the old sessions', async () => {
    const account = await register('a@example.test');
    const admin = await openAdmin();
    const { html } = await admin('/users/password', { user: userId((await admin('')).html, account.email), password: '' });
    const password = /New password for a@example\.test: ([\w-]+)/.exec(html)![1];
    expect((await submit('/auth/login', { email: account.email, password: PASSWORD })).status).toBe(400);
    expect((await submit('/auth/login', { email: account.email, password })).status).toBe(200);
    const refresh = await fetch(`${base()}/auth/refresh`, { method: 'POST', body: JSON.stringify({ session_token: account.token }) });
    expect(refresh.status).toBe(401);
  });

  it('deletes a user only once confirmed, and keeps their organization', async () => {
    const { a, bob, b, orgId } = await teamOfTwo();
    await api('POST', '/teams', bob.jwt, { name: 'Solo' });
    const socket = rawSocket(b, 'team');
    await socket.opened;
    const admin = await openAdmin();
    const user = userId((await admin('')).html, bob.email);
    await admin('/users/delete', { user });
    expect((await api('GET', '/teams', bob.jwt)).status).toBe(200);

    const { html } = await admin('/users/delete', { user, confirmed: 'yes' });
    expect(html).toContain('value="Solo"');
    expect((await api('GET', '/teams', bob.jwt)).status).toBe(401);
    await eventually(() => expect(socket.closeCode()).toBe(4002));
    expect((await api('GET', `/teams/${orgId}/members`, a.jwt)).data.members).toHaveLength(1);
  });

  const orgIdOf = (html: string, name: string) =>
    new RegExp(`name="organization" value="([^"]+)"><input name="name"[^>]*value="${name}"`).exec(html)![1];

  it('puts one person in several organizations, each with its own role', async () => {
    const admin = await openAdmin();
    expect((await admin('/organizations/add', { name: ' ' })).status).toBe(400);
    await admin('/organizations/add', { name: 'Sales' });
    const { html } = await admin('/organizations/add', { name: 'R&D' });
    const sales = orgIdOf(html, 'Sales');
    const research = orgIdOf(html, 'R&#38;D');
    const ana = await register('ana@example.test');
    const user = userId((await admin('')).html, ana.email);
    await admin('/users/organization', { user, organization: sales, role: 'viewer' });
    await admin('/users/organization', { user, organization: research, role: 'admin' });
    expect((await api('GET', '/teams', ana.jwt)).data.teams).toMatchObject([
      { name: 'Sales', role: 'viewer', membershipType: 'active_member', projects: [] },
      { name: 'R&D', role: 'admin', membershipType: 'active_member', projects: [] },
    ]);

    // The app links a folder later. That first project is the one its "relink" button changes.
    const inResearch = await enter(ana, research);
    await api('POST', `/teams/${research}/projects`, inResearch.jwt, { name: 'Lab', gitRemoteHash: 'old' });
    await api('PUT', `/teams/${research}/project-identity`, inResearch.jwt, { gitRemoteHash: 'new' });
    expect((await api('GET', `/teams/${research}/projects`, inResearch.jwt)).data.projects).toMatchObject([{ gitRemoteHash: 'new' }]);
  });

  it('changes a role, removes a member, and renames and deletes an organization', async () => {
    const { a, b, alice, orgId } = await teamOfTwo();
    await (await openTeam(a)).registerDocument('notes', 'Notes', 'markdown');
    const socketB = rawSocket(b, 'team');
    const socketA = rawSocket(a, 'team');
    await Promise.all([socketA.opened, socketB.opened]);
    const admin = await openAdmin();

    expect((await admin('/members/role', { member: b.memberId, role: 'guest' })).status).toBe(400);
    await admin('/members/role', { member: b.memberId, role: 'admin' });
    expect((await api('GET', `/teams/${orgId}/members`, b.jwt)).data.callerRole).toBe('admin');
    await admin('/members/remove', { member: b.memberId });
    await eventually(() => expect(socketB.closeCode()).toBe(4002));

    await admin('/organizations/rename', { organization: orgId, name: 'Design' });
    expect((await api('GET', '/teams', alice.jwt)).data.teams).toMatchObject([{ name: 'Design' }]);
    expect((await admin('/organizations/delete', { organization: orgId })).html).toContain('pages are deleted (1)');
    expect((await api('GET', '/teams', alice.jwt)).data.teams).toHaveLength(1);
    await admin('/organizations/delete', { organization: orgId, confirmed: 'yes' });
    expect((await api('GET', '/teams', alice.jwt)).data.teams).toEqual([]);
    await eventually(() => expect(socketA.closeCode()).toBe(4002));
  });
});

describe('organizations', () => {
  it('shows an invitation, then activates it when the invited person enters', async () => {
    const alice = await register('alice@example.test');
    const bob = await register('bob@example.test');
    const { data: org } = await api('POST', '/teams', alice.jwt, { name: 'Studio', gitRemoteHash: 'abc' });
    const a = await enter(alice, org.orgId);
    await api('POST', `/teams/${org.orgId}/invite`, a.jwt, { email: bob.email });

    const pending = (await api('GET', '/teams', bob.jwt)).data.teams;
    expect(pending).toMatchObject([{ orgId: org.orgId, gitRemoteHash: 'abc', membershipType: 'invited_member', teamMemberId: null }]);

    const team = await openTeam(a);
    const b = await enter(bob, org.orgId);
    expect((await api('GET', '/teams', bob.jwt)).data.teams).toMatchObject([
      { membershipType: 'active_member', teamMemberId: b.memberId, owningPersonalOrgId: bob.personalOrgId },
    ]);
    await eventually(() => expect(team.getTeamState()?.members.map((m) => m.email)).toEqual([alice.email, bob.email]));
  });

  it('keeps outsiders and personal tokens out', async () => {
    const { alice, orgId } = await teamOfTwo();
    const eve = await register('eve@example.test');
    expect((await api('POST', `/teams/${orgId}/switch`, eve.jwt, { sessionToken: eve.token })).status).toBe(403);
    expect((await api('POST', `/teams/${orgId}/switch`, eve.jwt, { sessionToken: alice.token })).status).toBe(401);
    expect((await api('GET', `/teams/${orgId}/members`, eve.jwt)).status).toBe(403);
    expect((await api('GET', `/teams/${orgId}/members`, alice.jwt)).status).toBe(403);
    const socket = rawSocket({ orgId, jwt: eve.jwt as TeamJwt, memberId: '' as TeamMemberId }, 'team');
    expect(await socket.opened).toBe(false);
  });

  it('lets only admins manage people and never leaves an organization without one', async () => {
    const { a, b, orgId } = await teamOfTwo();
    expect((await api('POST', `/teams/${orgId}/invite`, b.jwt, { email: 'x@example.test' })).status).toBe(403);
    expect((await api('PUT', `/teams/${orgId}/members/${b.memberId}`, b.jwt, { role: 'admin' })).status).toBe(403);
    expect((await api('PUT', `/teams/${orgId}/members/${a.memberId}`, a.jwt, { role: 'member' })).status).toBe(409);
    expect((await api('DELETE', `/teams/${orgId}/members/${a.memberId}`, a.jwt)).status).toBe(409);
  });

  it('refuses a guest rather than giving them the whole organization', async () => {
    const { a, orgId } = await teamOfTwo();
    expect((await api('POST', `/teams/${orgId}/invite`, a.jwt, { email: 'x@example.test', role: 'guest' })).status).toBe(400);
  });

  it('cuts a removed member off at once', async () => {
    const { a, b, orgId } = await teamOfTwo();
    const socket = rawSocket(b, 'team');
    expect(await socket.opened).toBe(true);
    await api('DELETE', `/teams/${orgId}/members/${b.memberId}`, a.jwt);
    await eventually(() => expect(socket.closeCode()).toBe(4002));
    expect((await api('GET', `/teams/${orgId}/members`, b.jwt)).status).toBe(403);
  });
});

describe('shared pages', () => {
  it('carries edits both ways between two people, and keeps them across a restart', async () => {
    const { a, b } = await teamOfTwo();
    const teamA = await openTeam(a);
    const teamB = await openTeam(b);
    expect(await teamA.registerDocument('notes', 'Notes', 'markdown')).toBe(true);
    await eventually(() => expect(teamB.getDocuments()).toMatchObject([{ documentId: 'notes', title: 'Notes', hasContent: false }]));

    const docA = await openDocument(a, 'notes');
    expect(docA.wasEmpty).toBe(true);
    const docB = await openDocument(b, 'notes');
    docA.text.insert(0, 'Hello');
    await eventually(() => expect(docB.text.toString()).toBe('Hello'));
    docB.text.insert(5, ' team');
    await eventually(() => expect(docA.text.toString()).toBe('Hello team'));
    // The page list settles on the last writer, not on whoever typed first.
    await eventually(() => expect(teamA.getDocuments()).toMatchObject([{ lastWriterUserId: b.memberId }]), 5000);
    // The client only carries the field while it is false.
    expect(teamA.getDocuments()[0].hasContent).toBeUndefined();

    for (const cleanup of cleanups.splice(0)) cleanup();
    await server.close();
    server = await start();
    const reopened = await openDocument(b, 'notes');
    expect(reopened.wasEmpty).toBe(false);
    expect(reopened.text.toString()).toBe('Hello team');
  });

  it('renames, moves, trashes and purges pages for everyone', async () => {
    const { a, b } = await teamOfTwo();
    const teamA = await openTeam(a);
    const teamB = await openTeam(b);
    await teamA.registerDocument('parent', 'Parent', 'markdown');
    await teamA.registerDocument('child', 'Child', 'markdown', 'parent');
    const seen = (id: string) => teamB.getDocuments().find((doc) => doc.documentId === id);

    await teamA.updateDocumentTitle('child', 'Renamed');
    await eventually(() => expect(seen('child')).toMatchObject({ title: 'Renamed', parentFolderId: 'parent' }));

    const raw = rawSocket(a, 'team');
    await raw.opened;
    raw.send({ type: 'docMove', documentId: 'parent', newParentFolderId: 'child', requestId: 'r1' });
    raw.send({ type: 'docIndexRemove', documentId: 'parent', purge: true, requestId: 'r2' });
    await eventually(() => expect(raw.messages.filter((m) => m.type === 'error')).toMatchObject([
      { code: 'folder_cycle', requestId: 'r1' }, { code: 'not_in_trash', requestId: 'r2' },
    ]));

    // Without `purge` a removal is recoverable.
    raw.send({ type: 'docIndexRemove', documentId: 'parent' });
    await eventually(() => expect(seen('parent')?.trashedAt).toBeTypeOf('number'));
    raw.send({ type: 'docIndexRemove', documentId: 'parent', purge: true });
    await eventually(() => expect(teamB.getDocuments()).toMatchObject([{ documentId: 'child', parentFolderId: null }]));
  });

  it('refuses writes from a viewer, including one demoted while connected', async () => {
    const { a, b, orgId } = await teamOfTwo();
    await (await openTeam(a)).registerDocument('notes', 'Notes', 'markdown');
    const socket = rawSocket(b, 'doc:notes');
    await socket.opened;
    socket.send({ type: 'docUpdate', encryptedUpdate: yUpdate('one'), iv: '', clientUpdateId: 'u1' });
    await eventually(() => expect(socket.messages).toContainEqual({ type: 'docUpdateAck', clientUpdateId: 'u1', sequence: 1 }));
    await api('PUT', `/teams/${orgId}/members/${b.memberId}`, a.jwt, { role: 'viewer' });
    socket.send({ type: 'docUpdate', encryptedUpdate: yUpdate('two'), iv: '', clientUpdateId: 'u2' });
    socket.send({ type: 'docSyncRequest', sinceSeq: 0 });
    await eventually(() => expect(socket.messages.slice(-2)).toMatchObject([
      { type: 'error', code: 'document_read_only', clientUpdateId: 'u2' },
      { type: 'docSyncResponse', serverHead: 1, canWrite: false },
    ]));
  });

  it('keeps an update that the compacting client had missed', async () => {
    const { a } = await teamOfTwo();
    await (await openTeam(a)).registerDocument('notes', 'Notes', 'markdown');
    const socket = rawSocket(a, 'doc:notes');
    await socket.opened;
    socket.send({ type: 'docUpdate', encryptedUpdate: yUpdate('[first]'), iv: '' });
    socket.send({ type: 'docUpdate', encryptedUpdate: yUpdate('[second]'), iv: '' });
    socket.send({ type: 'docCompact', encryptedState: yUpdate('[third]'), iv: '', replacesUpTo: 2, clientCompactId: 'c1' });
    socket.send({ type: 'docCompact', encryptedState: yUpdate('x'), iv: '', replacesUpTo: 9, clientCompactId: 'c2' });
    socket.send({ type: 'docUpdate', encryptedUpdate: 'bm90IHlqcw==', iv: '', clientUpdateId: 'bad' });
    await eventually(() => expect(socket.messages.filter((m) => m.type !== 'docIndexBroadcast')).toMatchObject([
      { type: 'docCompactAck', clientCompactId: 'c1', accepted: true },
      { type: 'docCompactAck', clientCompactId: 'c2', accepted: false },
      { type: 'error', code: 'document_update_invalid', clientUpdateId: 'bad' },
    ]));
    const { text } = await openDocument(a, 'notes');
    for (const part of ['[first]', '[second]', '[third]']) expect(text.toString()).toContain(part);
  });

  it('delivers a long history page by page', async () => {
    const { a } = await teamOfTwo();
    await (await openTeam(a)).registerDocument('notes', 'Notes', 'markdown');
    const writer = await openDocument(a, 'notes');
    const socket = rawSocket(a, 'doc:notes');
    await socket.opened;
    for (let i = 0; i < 250; i++) socket.send({ type: 'docUpdate', encryptedUpdate: yUpdate('.'), iv: '' });
    await eventually(() => expect(writer.text.length).toBe(250));
    expect((await openDocument(a, 'notes')).text.length).toBe(250);
  });
});
