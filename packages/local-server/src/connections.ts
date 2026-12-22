import type { WebSocket } from 'ws';
import type { MemberRow, Store } from './store.ts';

/** Close codes the app treats as final instead of reconnecting (`collabCloseCodes.ts`). */
export const CLOSE_REMOVED_FROM_TEAM = 4002;
export const CLOSE_ACCESS_REVOKED = 4003;

export interface Connection {
  socket: WebSocket;
  orgId: string;
  memberId: string;
  /** Null on the team room. */
  documentId: string | null;
}

/** The sockets open right now, and who may still use them. */
export class Connections {
  private readonly open = new Set<Connection>();
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  add(connection: Connection): void {
    this.open.add(connection);
  }

  remove(connection: Connection): void {
    this.open.delete(connection);
  }

  /** The member behind a socket as of now, so a removal or a new role applies to sockets already open. */
  activeMember(connection: Connection): MemberRow | null {
    const member = this.store.member(connection.orgId, connection.memberId);
    return member?.active ? member : null;
  }

  send(connection: Connection, message: object): void {
    if (connection.socket.readyState === connection.socket.OPEN) connection.socket.send(JSON.stringify(message));
  }

  broadcast(orgId: string, documentId: string | null, message: object, except?: Connection): void {
    const text = JSON.stringify(message);
    for (const connection of this.open) {
      if (connection === except || connection.orgId !== orgId || connection.documentId !== documentId) continue;
      if (connection.socket.readyState === connection.socket.OPEN) connection.socket.send(text);
    }
  }

  closeWhere(matches: (connection: Connection) => boolean, code: number): void {
    for (const connection of [...this.open]) if (matches(connection)) connection.socket.close(code);
  }
}
