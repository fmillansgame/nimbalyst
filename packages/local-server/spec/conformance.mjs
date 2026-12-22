// Checks a running server against ../spec.md. Usage: node conformance.mjs http://host:port
// Needs Node.js 22 or later and the `yjs` package.
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as Y from 'yjs';

const base = process.argv[2]?.replace(/\/$/, '');
if (!base) {
  console.error('Usage: node conformance.mjs http://host:port');
  process.exit(2);
}
const wsBase = base.replace(/^http/, 'ws');
const TIMEOUT_MS = 5_000;
const sockets = [];
let failures = 0;

async function check(name, run) {
  try {
    await run();
    console.log(`ok    ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
}

function equal(actual, expected, what) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function truthy(value, what) {
  if (!value) throw new Error(what);
}

async function eventually(find, what) {
  for (const end = Date.now() + TIMEOUT_MS; Date.now() < end;) {
    const found = find();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

async function call(method, path, { token, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${method} ${path} answered ${response.status} with a body that is not JSON: ${text.slice(0, 80)}`);
  }
  if (!response.ok) truthy(typeof data.error === 'string', `${method} ${path} answered ${response.status} without an "error" text`);
  return { status: response.status, data };
}

async function ok(method, path, options) {
  const { status, data } = await call(method, path, options);
  truthy(status >= 200 && status < 300, `${method} ${path} answered ${status}: ${data.error}`);
  return data;
}

async function refused(expected, method, path, options) {
  equal((await call(method, path, options)).status, expected, `status of ${method} ${path}`);
}

/** Receive a session the way the app does. */
async function signIn(label) {
  const state = randomUUID();
  let received;
  const listener = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname !== '/auth/callback' || url.searchParams.get('state') !== state) return response.writeHead(404).end();
    let body = '';
    for await (const chunk of request) body += chunk;
    received = { method: request.method, inUrl: url.searchParams.has('session_token'), ...Object.fromEntries(new URLSearchParams(body)) };
    response.end('Done. Go back to the terminal.');
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const redirect = `http://127.0.0.1:${listener.address().port}/auth/callback`;
  console.log(`\nSign in as the ${label} test account:\n  ${base}/auth/login/google?client_redirect=${encodeURIComponent(redirect)}&state=${state}\n`);
  while (!received) await new Promise((resolve) => setTimeout(resolve, 100));
  listener.closeAllConnections();
  listener.close();
  return received;
}

/** The HTTP status with which a WebSocket upgrade is answered. */
function upgradeStatus(room, token) {
  const request = base.startsWith('https') ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const attempt = request(`${base}/sync/${room}?token=${encodeURIComponent(token)}`, {
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from(randomUUID().slice(0, 16)).toString('base64'),
      },
    });
    attempt.on('response', (response) => { response.resume(); resolve(response.statusCode); });
    attempt.on('upgrade', (_response, socket) => { socket.destroy(); resolve(101); });
    attempt.on('error', reject);
    attempt.end();
  });
}

async function open(member, room) {
  const socket = new WebSocket(
    `${wsBase}/sync/org:${member.orgId}:${room}?token=${encodeURIComponent(member.jwt)}&platform=desktop&version=0.0.0`);
  sockets.push(socket);
  const received = [];
  const connection = {
    received,
    closeCode: undefined,
    send: (message) => socket.send(JSON.stringify(message)),
    /** The first message not taken yet that matches. */
    next: (type, matches = () => true) => eventually(() => {
      const index = received.findIndex((message) => message.type === type && matches(message));
      return index >= 0 && received.splice(index, 1)[0];
    }, `${type} on ${room}`),
  };
  socket.addEventListener('message', (event) => received.push(JSON.parse(event.data)));
  socket.addEventListener('close', (event) => { connection.closeCode = event.code; });
  await eventually(() => socket.readyState === WebSocket.OPEN, `the ${room} socket to open`);
  return connection;
}

const base64 = (bytes) => Buffer.from(bytes).toString('base64');

/** An update from an independent author, so that several can be merged in any order. */
function insertion(text) {
  const doc = new Y.Doc();
  doc.getText('body').insert(0, text);
  return base64(Y.encodeStateAsUpdate(doc));
}

/** Download a page completely, as the app does. */
async function download(connection, sinceSeq = 0) {
  const doc = new Y.Doc();
  for (let since = sinceSeq; ;) {
    connection.send({ type: 'docSyncRequest', sinceSeq: since });
    const response = await connection.next('docSyncResponse');
    if (response.snapshot) {
      equal(response.snapshot.iv, '', 'snapshot iv');
      Y.applyUpdate(doc, Buffer.from(response.snapshot.encryptedState, 'base64'));
    }
    for (const update of response.updates) {
      equal(update.iv, '', 'update iv');
      Y.applyUpdate(doc, Buffer.from(update.encryptedUpdate, 'base64'));
    }
    if (!response.hasMore) return { response, text: doc.getText('body').toString() };
    truthy(response.cursor > since, 'hasMore is true but cursor did not advance');
    since = response.cursor;
  }
}

async function run() {
  await check('GET /health answers without authentication', async () => {
    equal((await fetch(`${base}/health`, { redirect: 'error' })).status, 200, 'status');
  });
  await check('sign-in refuses to send a session anywhere but to the app', async () => {
    const good = 'http://127.0.0.1:50123/auth/callback';
    for (const [redirect, state] of [
      ['https://evil.example/auth/callback', 's'], ['http://127.0.0.1.evil.example:80/auth/callback', 's'],
      ['http://localhost:50123/auth/callback', 's'], ['http://127.0.0.1:50123/other', 's'],
      ['http://127.0.0.1/auth/callback', 's'], ['http://user@127.0.0.1:50123/auth/callback', 's'], [good, ''],
    ]) {
      const query = new URLSearchParams({ client_redirect: redirect, state });
      const { status } = await fetch(`${base}/auth/login/google?${query}`, { redirect: 'manual' });
      equal(status, 400, `status for client_redirect=${redirect} state=${state}`);
    }
  });

  const alice = await signIn('first');
  const bob = await signIn('second');

  await check('sign-in hands over a complete session in a form body', async () => {
    for (const session of [alice, bob]) {
      equal([session.method, session.inUrl], ['POST', false], 'method, and token in the address');
      for (const field of ['session_token', 'session_jwt', 'user_id', 'org_id', 'email', 'expires_at']) {
        truthy(session[field], `${field} is missing`);
      }
      truthy(Date.parse(session.expires_at) > Date.now(), 'expires_at is not a date in the future');
    }
    truthy(alice.user_id !== bob.user_id, 'Both sign-ins are the same account; use two');
  });

  const checkClaims = (jwt, sub, orgId) => {
    equal(jwt.split('.').length, 3, 'parts in the token');
    const claims = claimsOf(jwt);
    equal(claims.sub, sub, 'sub');
    equal(claims.organization_id, orgId, 'organization_id');
    equal(claims['https://stytch.com/organization']?.organization_id, orgId, 'namespaced organization_id');
    truthy(claims.exp - Date.now() / 1000 > 90, 'the token lives for less than 90 seconds');
  };
  await check('personal tokens carry the claims the app reads', () => {
    for (const session of [alice, bob]) checkClaims(session.session_jwt, session.user_id, session.org_id);
  });

  await check('POST /auth/refresh renews the personal token', async () => {
    for (const session of [alice, bob]) {
      const fresh = await ok('POST', '/auth/refresh', { body: { session_token: session.session_token } });
      equal([fresh.user_id, fresh.org_id, fresh.email], [session.user_id, session.org_id, session.email], 'user_id, org_id, email');
      checkClaims(fresh.session_jwt, session.user_id, session.org_id);
      truthy(fresh.session_token, 'session_token is missing');
      Object.assign(session, fresh); // Signing in twice by hand may have outlived the first token.
    }
  });
  await check('an unknown session and bad tokens give 401', async () => {
    await refused(401, 'POST', '/auth/refresh', { body: { session_token: 'unknown' } });
    await refused(401, 'GET', '/api/teams');
    const [header, payload, signature] = alice.session_jwt.split('.');
    const forged = Buffer.from(JSON.stringify({ ...claimsOf(alice.session_jwt), exp: 4102444800 })).toString('base64url');
    await refused(401, 'GET', '/api/teams', { token: `${header}.${forged}.${signature}` });
    const unsigned = Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url');
    await refused(401, 'GET', '/api/teams', { token: `${unsigned}.${payload}.` });
  });
  const personal = { alice: alice.session_jwt, bob: bob.session_jwt };

  const enter = async (session, orgId) => {
    const data = await ok('POST', `/api/teams/${orgId}/switch`, { token: session.session_jwt, body: { sessionToken: session.session_token } });
    truthy(data.sessionToken, 'sessionToken is missing');
    return { ...data, orgId, jwt: data.sessionJwt, memberId: data.teamMemberId };
  };
  await check('switch renews the token of the personal organization', async () => {
    checkClaims((await enter(alice, alice.org_id)).jwt, alice.user_id, alice.org_id);
  });

  // Everything below needs an organization, so a failure here ends the run.
  const name = `Conformance ${randomUUID().slice(0, 8)}`;
  const created = await ok('POST', '/api/teams', { token: personal.alice, body: { name, gitRemoteHash: 'hash-1' } });
  const { orgId } = created;
  const path = `/api/teams/${orgId}`;
  const a = await enter(alice, orgId);
  const teamOf = async (token) => (await ok('GET', '/api/teams', { token })).teams.find((team) => team.orgId === orgId);
  try {
    await check('creating an organization makes its author an active admin', async () => {
      truthy(!/[:/]/.test(orgId), 'the organization id contains ":" or "/"');
      equal([created.name, created.teamMemberId, created.owningPersonalOrgId], [name, a.memberId, alice.org_id], 'response');
      const team = await teamOf(personal.alice);
      equal([team.role, team.membershipType, team.teamMemberId, team.owningPersonalOrgId, team.gitRemoteHash],
        ['admin', 'active_member', a.memberId, alice.org_id, 'hash-1'], 'the organization in GET /api/teams');
      equal([team.projects.length, team.projects[0].gitRemoteHash, team.projects[0].teamProjectId], [1, 'hash-1', team.teamProjectId], 'projects');
    });
    await check('switch gives a token for the member, and records the binding', () => {
      checkClaims(a.jwt, a.memberId, orgId);
      truthy(a.memberId !== alice.user_id, 'the member id is the user id');
      equal([a.owningPersonalOrgId, a.bindingRecorded], [alice.org_id, true], 'owningPersonalOrgId, bindingRecorded');
    });
    await check('key custody is always managed by the server', async () => {
      equal((await ok('POST', `${path}/set-key-custody-mode`, { token: a.jwt, body: { mode: 'server-managed' } })).mode, 'server-managed', 'mode');
      equal((await ok('GET', `${path}/key-status`, { token: a.jwt })).mode, 'server-managed', 'mode');
    });
    await check('settings turn messaging off explicitly, and there are no conversations', async () => {
      const { settings } = await ok('GET', `${path}/settings`, { token: a.jwt });
      equal([settings.messaging?.roomsEnabled, settings.messaging?.dmsEnabled], [false, false], 'roomsEnabled, dmsEnabled');
      equal((await ok('GET', `${path}/conversations`, { token: a.jwt })).conversations, [], 'conversations');
    });
    await check('outsiders and personal tokens are kept out', async () => {
      await refused(403, 'POST', `${path}/switch`, { token: personal.bob, body: { sessionToken: bob.session_token } });
      await refused(401, 'POST', `${path}/switch`, { token: personal.bob, body: { sessionToken: alice.session_token } });
      await refused(403, 'GET', `${path}/members`, { token: personal.bob });
      await refused(403, 'GET', `${path}/members`, { token: personal.alice });
      equal(await upgradeStatus(`org:${orgId}:team`, personal.bob), 403, 'status of the upgrade with a token for another organization');
      equal(await upgradeStatus(`org:${orgId}:team`, 'nonsense'), 401, 'status of the upgrade with an invalid token');
    });

    const teamA = await open(a, 'team');
    await check('teamSync answers with the state and the capability flags', async () => {
      teamA.send({ type: 'teamSync' });
      const { team } = await teamA.next('teamSyncResponse');
      equal([team.metadata.orgId, team.metadata.name], [orgId, name], 'metadata');
      equal(team.members.map((member) => member.userId), [a.memberId], 'members');
      equal([team.documents, team.folders], [[], []], 'documents, folders');
      equal([team.pageTree, team.authorWriteEcho, team.authorTitleEcho], [true, true, true], 'pageTree, authorWriteEcho, authorTitleEcho');
      equal(team.settings?.messaging?.roomsEnabled, false, 'settings.messaging.roomsEnabled');
      teamA.send({ type: 'folderIndexSync' });
      teamA.send({ type: 'feedbackIndexSync' });
      equal((await teamA.next('folderIndexSyncResponse')).folders, [], 'folders');
      equal((await teamA.next('feedbackIndexSyncResponse')).entries, [], 'entries');
    });

    await check('an invitation is visible, then accepted by switch', async () => {
      await refused(400, 'POST', `${path}/invite`, { token: a.jwt, body: { email: bob.email, role: 'guest' } });
      await ok('POST', `${path}/invite`, { token: a.jwt, body: { email: bob.email.toUpperCase() } });
      await refused(409, 'POST', `${path}/invite`, { token: a.jwt, body: { email: bob.email } });
      const pending = await teamOf(personal.bob);
      equal([pending.membershipType, pending.teamMemberId, pending.owningPersonalOrgId], ['invited_member', null, null], 'the invitation');
    });
    const b = await enter(bob, orgId);
    await check('accepting an invitation tells the organization', async () => {
      equal((await teamA.next('memberAdded')).member.userId, b.memberId, 'userId');
      const { callerRole, members } = await ok('GET', `${path}/members`, { token: b.jwt });
      equal([callerRole, members.map((member) => [member.memberId, member.status, member.role])],
        ['member', [[a.memberId, 'active', 'admin'], [b.memberId, 'active', 'member']]], 'members');
    });
    await check('only admins manage people, and one always remains', async () => {
      await refused(403, 'POST', `${path}/invite`, { token: b.jwt, body: { email: 'x@example.test' } });
      await refused(403, 'PUT', `${path}/members/${b.memberId}`, { token: b.jwt, body: { role: 'admin' } });
      await refused(409, 'PUT', `${path}/members/${a.memberId}`, { token: a.jwt, body: { role: 'member' } });
      await refused(409, 'DELETE', `${path}/members/${a.memberId}`, { token: a.jwt });
    });
    await check('projects can be added and the primary one relinked', async () => {
      const added = await ok('POST', `${path}/projects`, { token: a.jwt, body: { name: 'Second', gitRemoteHash: 'hash-2' } });
      await ok('PUT', `${path}/project-identity`, { token: a.jwt, body: { gitRemoteHash: 'hash-3' } });
      const { projects } = await ok('GET', `${path}/projects`, { token: b.jwt });
      equal(projects.map((project) => project.gitRemoteHash), ['hash-3', 'hash-2'], 'hashes, primary first');
      equal(projects[1].teamProjectId, added.teamProjectId, 'teamProjectId');
      const { grants } = await ok('GET', `${path}/project-access?projectId=${added.teamProjectId}`, { token: a.jwt });
      equal(grants.map((grant) => grant.projectRole), ['project-admin', 'project-editor'], 'project roles');
    });

    const teamB = await open(b, 'team');
    const register = (documentId, title, extra) => teamA.send({
      type: 'docIndexRegister', documentId, encryptedTitle: title, titleIv: '', documentType: 'markdown', projectId: null, parentFolderId: null, ...extra,
    });
    const about = (documentId) => (message) => message.document.documentId === documentId;
    const page = `page ${randomUUID().slice(0, 8)}:100%/a`; // An awkward id, to test the decoding of addresses.
    const pageRoom = `doc:${encodeURIComponent(page)}`;

    await check('a page socket gives 404 before the page is registered', async () => {
      equal(await upgradeStatus(`org:${orgId}:${pageRoom}`, a.jwt), 404, 'status');
    });
    await check('registering a page acknowledges the author and tells the others', async () => {
      register(page, 'Notes');
      await teamA.next('docIndexRegistered', (message) => message.documentId === page);
      const { document } = await teamB.next('docIndexBroadcast', about(page));
      equal([document.encryptedTitle, document.titleIv, document.hasContent, document.trashedAt, document.parentFolderId, document.createdBy],
        ['Notes', '', false, null, null, a.memberId], 'the page');
      equal(document.projectId, (await teamOf(personal.alice)).teamProjectId, 'projectId');
    });
    await check('a rename reaches its author too', async () => {
      teamA.send({ type: 'docIndexUpdate', documentId: page, encryptedTitle: 'Renamed', titleIv: '', requestId: 'r0' });
      for (const team of [teamA, teamB]) {
        equal((await team.next('docIndexBroadcast', about(page))).document.encryptedTitle, 'Renamed', 'title');
      }
    });
    await check('pages nest, and refusals carry the requestId', async () => {
      register('parent', 'Parent');
      await teamB.next('docIndexBroadcast', about('parent'));
      register('child', 'Child', { parentFolderId: 'parent', sortOrder: 1.5 });
      const { document } = await teamB.next('docIndexBroadcast', about('child'));
      equal([document.parentFolderId, document.parentKind, document.sortOrder], ['parent', 'page', 1.5], 'parent, kind, order');
      for (const [message, code] of [
        [{ type: 'docMove', documentId: 'parent', newParentFolderId: 'child', requestId: 'r1' }, 'folder_cycle'],
        [{ type: 'docMove', documentId: 'child', newParentFolderId: 'missing', requestId: 'r2' }, 'folder_not_found'],
        [{ type: 'docMove', documentId: 'missing', newParentFolderId: null, requestId: 'r3' }, 'document_not_found'],
        [{ type: 'docIndexRemove', documentId: 'parent', purge: true, requestId: 'r4' }, 'not_in_trash'],
      ]) {
        teamA.send(message);
        equal((await teamA.next('error', (error) => error.requestId === message.requestId)).code, code, `code for ${message.requestId}`);
      }
    });
    await check('a removal goes to Trash, and only a purge deletes', async () => {
      const parentPage = await open(b, 'doc:parent');
      teamA.send({ type: 'docIndexRemove', documentId: 'parent' });
      truthy((await teamB.next('docIndexBroadcast', (m) => about('parent')(m) && m.document.trashedAt)).document, 'trashedAt');
      teamA.send({ type: 'docRestore', documentId: 'parent' });
      await teamB.next('docIndexBroadcast', (m) => about('parent')(m) && m.document.trashedAt === null);
      teamA.send({ type: 'docTrash', documentId: 'parent', trashedAt: 1700000000000 });
      equal((await teamB.next('docIndexBroadcast', about('parent'))).document.trashedAt, 1700000000000, 'trashedAt');
      teamA.send({ type: 'docIndexRemove', documentId: 'parent', purge: true });
      equal((await teamB.next('docIndexBroadcast', about('child'))).document.parentFolderId, null, 'parent of the child');
      for (const team of [teamA, teamB]) await team.next('docIndexRemoveBroadcast', (message) => message.documentId === 'parent');
      equal(await eventually(() => parentPage.closeCode, 'the page socket to close'), 4003, 'close code');
      teamA.send({ type: 'docIndexSync' });
      const { documents } = await teamA.next('docIndexSyncResponse');
      equal(documents.map((document) => document.documentId).sort(), ['child', page].sort(), 'remaining pages');
    });

    const pageA = await open(a, pageRoom);
    const pageB = await open(b, pageRoom);
    await check('a new page says it has no state', async () => {
      const { response } = await download(pageA);
      equal([response.updates, response.snapshot, response.cursor, response.serverHead, response.serverHasState, response.canWrite, response.lastWriterUserId],
        [[], undefined, 0, 0, false, true, null], 'updates, snapshot, cursor, serverHead, serverHasState, canWrite, lastWriterUserId');
    });
    const one = insertion('[one]');
    await check('an update is acknowledged, sent to the others only, and announced', async () => {
      pageA.send({ type: 'docUpdate', encryptedUpdate: one, iv: '', clientUpdateId: 'u1' });
      equal((await pageA.next('docUpdateAck')).sequence, 1, 'sequence');
      equal(await pageB.next('docUpdateBroadcast'), { type: 'docUpdateBroadcast', encryptedUpdate: one, iv: '', senderId: a.memberId, sequence: 1 }, 'broadcast');
      const { document } = await teamB.next('docIndexBroadcast', (m) => about(page)(m) && m.document.hasContent);
      equal(document.lastWriterUserId, a.memberId, 'lastWriterUserId');
      pageA.send({ type: 'docSyncRequest', sinceSeq: 1 });
      const response = await pageA.next('docSyncResponse');
      truthy(!pageA.received.some((message) => message.type === 'docUpdateBroadcast'), 'the author received its own update');
      equal([response.updates, response.cursor, response.serverHead, response.serverHasState, response.lastWriterUserId],
        [[], 1, 1, true, a.memberId], 'sync from the head');
    });
    await check('an unreadable update is refused and not stored', async () => {
      pageA.send({ type: 'docUpdate', encryptedUpdate: 'bm90IHlqcw==', iv: '', clientUpdateId: 'bad' });
      equal((await pageA.next('error')).clientUpdateId, 'bad', 'clientUpdateId');
      equal((await download(pageA)).response.serverHead, 1, 'serverHead');
    });
    await check('cursors go to the others, unchanged', async () => {
      pageB.send({ type: 'docAwareness', encryptedState: 'e30=', iv: '' });
      equal(await pageA.next('docAwarenessBroadcast'), { type: 'docAwarenessBroadcast', encryptedState: 'e30=', iv: '', fromUserId: b.memberId }, 'broadcast');
    });
    await check('compaction never loses an update the app had missed', async () => {
      pageB.send({ type: 'docUpdate', encryptedUpdate: insertion('[two]'), iv: '', clientUpdateId: 'u2' });
      await pageB.next('docUpdateAck');
      pageA.send({ type: 'docCompact', encryptedState: insertion('[wrong]'), iv: '', replacesUpTo: 99, clientCompactId: 'c1' });
      equal((await pageA.next('docCompactAck', (m) => m.clientCompactId === 'c1')).accepted, false, 'accepted, beyond the head');
      pageA.send({ type: 'docCompact', encryptedState: one, iv: '', replacesUpTo: 2, clientCompactId: 'c2' });
      const { accepted } = await pageA.next('docCompactAck', (m) => m.clientCompactId === 'c2');
      if (!accepted) console.log('      (this server refuses compaction, which is allowed)');
      const { response, text } = await download(await open(b, pageRoom));
      equal([text.length, text.includes('[one]'), text.includes('[two]')], [10, true, true], `length and parts of "${text}"`);
      equal([response.serverHead, response.serverHasState], [2, true], 'serverHead, serverHasState');
      pageB.send({ type: 'docUpdate', encryptedUpdate: insertion('[three]'), iv: '', clientUpdateId: 'u3' });
      equal((await pageB.next('docUpdateAck')).sequence, 3, 'the sequence after a compaction');
    });

    await check('a long history downloads completely', async () => {
      register('long', 'Long');
      await teamA.next('docIndexRegistered', (message) => message.documentId === 'long');
      const long = await open(a, 'doc:long');
      for (let i = 0; i < 450; i++) long.send({ type: 'docUpdate', encryptedUpdate: insertion('.'), iv: '', clientUpdateId: `l${i}` });
      await long.next('docUpdateAck', (message) => message.sequence === 450);
      equal((await download(long)).text.length, 450, 'length of the text');
    });

    await check('a demotion applies to sockets already open', async () => {
      await ok('PUT', `${path}/members/${b.memberId}`, { token: a.jwt, body: { role: 'viewer' } });
      equal((await teamA.next('memberRoleChanged')).role, 'viewer', 'role');
      pageB.send({ type: 'docUpdate', encryptedUpdate: one, iv: '', clientUpdateId: 'u4' });
      const error = await pageB.next('error');
      equal([error.code, error.clientUpdateId], ['document_read_only', 'u4'], 'code, clientUpdateId');
      const { response, text } = await download(pageB);
      equal([response.canWrite, response.serverHead, text.length], [false, 3, 17], 'canWrite, serverHead, length of the text');
      teamB.send({ type: 'docMove', documentId: page, newParentFolderId: null, requestId: 'r5' });
      equal((await teamB.next('error', (m) => m.requestId === 'r5')).code, 'forbidden', 'code');
    });
    await check('a removed member is cut off at once', async () => {
      await ok('DELETE', `${path}/members/${b.memberId}`, { token: a.jwt });
      equal((await teamA.next('memberRemoved')).userId, b.memberId, 'userId');
      for (const connection of [teamB, pageB]) equal(await eventually(() => connection.closeCode, 'the socket to close'), 4002, 'close code');
      await refused(403, 'GET', `${path}/members`, { token: b.jwt });
      equal(await upgradeStatus(`org:${orgId}:team`, b.jwt), 403, 'status of the upgrade');
    });
    await check('settings and names can be changed', async () => {
      const settings = { version: 1, messaging: { roomsEnabled: false, dmsEnabled: false, roomCreation: 'members' } };
      equal((await ok('PUT', `${path}/settings`, { token: a.jwt, body: settings })).settings, settings, 'settings');
      equal((await teamA.next('orgSettingsUpdated')).settings, settings, 'broadcast');
      await ok('PUT', path, { token: a.jwt, body: { name: `${name} renamed` } });
      equal((await teamOf(personal.alice)).name, `${name} renamed`, 'name');
    });
  } finally {
    await check('deleting the organization removes it', async () => {
      await ok('DELETE', path, { token: a.jwt });
      equal(await teamOf(personal.alice), undefined, 'the organization in GET /api/teams');
    });
  }
}

await run().catch((error) => {
  failures++;
  console.log(`FAIL  the run stopped early\n      ${error.message}`);
});
for (const socket of sockets) socket.close();
console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
