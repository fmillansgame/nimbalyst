import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { AdminPage } from './adminPage.ts';
import { Auth, SignInError } from './auth.ts';
import { type Connection, Connections, CLOSE_REMOVED_FROM_TEAM } from './connections.ts';
import { DocumentRoom } from './documentRoom.ts';
import { parseAppCallback, sendInvalidFlowPage, sendLoginPage, sendSignedInPage } from './loginPage.ts';
import { Store } from './store.ts';
import { HttpError, TeamApi } from './teamApi.ts';
import { TeamRoom } from './teamRoom.ts';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SOCKET_MESSAGE_BYTES = 32 * 1024 * 1024;
const PING_INTERVAL_MS = 30_000;

export interface LocalServerOptions {
  dataDir: string;
  host: string;
  port: number;
  /** Opens `/admin`. */
  adminPassword?: string;
}

export interface LocalServer {
  port: number;
  auth: Auth;
  close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(request);
  if (!text) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, 'Invalid JSON');
  return value as Record<string, unknown>;
}

function sendJson(response: ServerResponse, status: number, value: object): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

export async function startLocalServer(options: LocalServerOptions): Promise<LocalServer> {
  const store = new Store(options.dataDir);
  const auth = new Auth(store, options.adminPassword);
  const connections = new Connections(store);
  const teamRoom = new TeamRoom(store, connections);
  const documentRoom = new DocumentRoom(store, connections, teamRoom);
  const teamApi = new TeamApi(store, auth, connections);
  const adminPage = new AdminPage(store, auth, teamApi);

  async function handleLoginForm(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const form = new URLSearchParams(await readBody(request));
    const flow = { clientRedirect: form.get('client_redirect') ?? '', state: form.get('state') ?? '' };
    const callback = parseAppCallback(flow.clientRedirect, flow.state);
    if (!callback) return sendInvalidFlowPage(response);
    const email = (form.get('email') ?? '').trim().toLowerCase();
    const password = form.get('password') ?? '';
    const client = request.socket.remoteAddress ?? '';
    try {
      const user = await auth.signIn(email, password, client);
      const session = auth.createSession(user);
      sendSignedInPage(response, callback, {
        session_token: session.token,
        session_jwt: auth.personalJwt(user),
        user_id: user.id,
        org_id: user.personal_org_id,
        email: user.email,
        expires_at: new Date(session.expiresAt).toISOString(),
      });
    } catch (error) {
      if (!(error instanceof SignInError)) throw error;
      sendLoginPage(response, flow, { error: error.message, email });
    }
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    switch (`${request.method} ${url.pathname}`) {
      case 'GET /health':
        return sendJson(response, 200, { status: 'ok' });
      // The app's "Continue with Google" button opens this address; here it leads to a local sign-in form.
      case 'GET /auth/login/google': {
        const clientRedirect = url.searchParams.get('client_redirect');
        const state = url.searchParams.get('state');
        if (!parseAppCallback(clientRedirect, state)) return sendInvalidFlowPage(response);
        return sendLoginPage(response, { clientRedirect: clientRedirect!, state: state! });
      }
      case 'POST /auth/login':
        return handleLoginForm(request, response);
      case 'POST /api/auth/magic-link':
        throw new HttpError(501, 'This server does not send email. Use the browser sign-in button instead.');
      case 'POST /auth/refresh': {
        const { session_token: token } = await readJson(request);
        const session = typeof token === 'string' ? auth.refreshSession(token) : null;
        if (!session) return sendJson(response, 401, { expired: true, error: 'Session expired' });
        return sendJson(response, 200, {
          session_token: token,
          session_jwt: auth.personalJwt(session.user),
          user_id: session.user.id,
          org_id: session.user.personal_org_id,
          email: session.user.email,
          expires_at: new Date(session.expiresAt).toISOString(),
        });
      }
    }

    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
      return adminPage.handle({
        method: request.method ?? '',
        path: url.pathname,
        form: new URLSearchParams(await readBody(request)),
        cookies: request.headers.cookie ?? '',
        client: request.socket.remoteAddress ?? '',
      }, response);
    }
    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found');
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    const identity = token ? auth.verifyJwt(token) : null;
    if (!identity) throw new HttpError(401, 'Not signed in');
    const [, , area, ...path] = url.pathname.split('/').map(decodeURIComponent);
    const body = await readJson(request);
    if (area === 'teams') return sendJson(response, 200, teamApi.handle(request.method ?? '', path, url.searchParams, identity, body));
    if (request.method === 'POST' && url.pathname === '/api/account/delete') {
      return sendJson(response, 200, teamApi.deleteAccount(identity));
    }
    throw new HttpError(501, `Not supported by this server yet: ${area}`);
  }

  const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      const known = error instanceof HttpError ? error : error instanceof URIError ? new HttpError(400, 'Invalid address') : null;
      if (!known) console.error('[local-server] Request failed:', error);
      if (response.headersSent) return response.destroy();
      sendJson(response, known?.status ?? 500, { error: known?.message ?? 'Server error' });
    });
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_SOCKET_MESSAGE_BYTES });

  /** Decide who a new socket is and which room it may enter, before the upgrade is accepted. */
  function admit(request: IncomingMessage): Omit<Connection, 'socket'> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const identity = auth.verifyJwt(url.searchParams.get('token') ?? '');
    if (!identity) throw new HttpError(401, 'Not signed in');
    const room = /^\/sync\/org:([^:/]+):(team|doc:([^/]+))$/.exec(url.pathname);
    if (!room) throw new HttpError(501, 'Room not supported');
    const [, orgId, , encodedDocumentId] = room;
    if (identity.orgId !== orgId || !store.member(orgId, identity.sub)?.active) throw new HttpError(403, 'Not a member');
    const documentId = encodedDocumentId ? decodeURIComponent(encodedDocumentId) : null;
    if (documentId && !documentRoom.exists(orgId, documentId)) throw new HttpError(404, 'Unknown page');
    return { orgId, memberId: identity.sub, documentId };
  }

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    let admitted: Omit<Connection, 'socket'>;
    try {
      admitted = admit(request);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 400;
      socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    sockets.handleUpgrade(request, socket, head, (webSocket) => {
      const connection: Connection = { socket: webSocket, ...admitted };
      connections.add(connection);
      let alive = true;
      const ping = setInterval(() => {
        if (!alive) return webSocket.terminate();
        alive = false;
        webSocket.ping();
      }, PING_INTERVAL_MS);
      webSocket.on('pong', () => { alive = true; });
      webSocket.on('error', () => webSocket.terminate());
      webSocket.on('close', () => {
        clearInterval(ping);
        connections.remove(connection);
      });
      webSocket.on('message', (data) => {
        try {
          const member = connections.activeMember(connection);
          if (!member) return webSocket.close(CLOSE_REMOVED_FROM_TEAM);
          const message = JSON.parse(data.toString());
          if (typeof message?.type !== 'string') return webSocket.close(1008);
          (connection.documentId === null ? teamRoom : documentRoom).handle(connection, member, message);
        } catch (error) {
          if (error instanceof SyntaxError) return webSocket.close(1008);
          // Closing makes the client reconnect and resend what was never acknowledged.
          console.error('[local-server] Message failed:', error);
          webSocket.close(1011);
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, resolve);
  });

  return {
    port: (server.address() as AddressInfo).port,
    auth,
    async close() {
      documentRoom.close();
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      store.close();
    },
  };
}
