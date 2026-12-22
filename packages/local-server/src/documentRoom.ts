import * as Y from 'yjs';
import type { Connection, Connections } from './connections.ts';
import { type MemberRow, type Store, canWrite } from './store.ts';
import type { TeamRoom } from './teamRoom.ts';

const PAGE_UPDATES = 200;
const PAGE_BYTES = 4 * 1024 * 1024;
const INDEX_ANNOUNCE_INTERVAL_MS = 2_000;

interface UpdateRow {
  sequence: number;
  data: Uint8Array;
  sender_id: string;
  created_at: number;
}

interface SnapshotRow {
  data: Uint8Array;
  replaces_up_to: number;
  created_at: number;
}

type Message = Record<string, unknown> & { type: string };

const toBase64 = (data: Uint8Array): string => Buffer.from(data).toString('base64');

/** Decode a payload and prove it is a readable Yjs update, so one broken client cannot poison a page. */
function readUpdate(payload: unknown, iv: unknown): Uint8Array | null {
  if (typeof payload !== 'string' || iv) return null;
  try {
    const bytes = new Uint8Array(Buffer.from(payload, 'base64'));
    Y.decodeUpdate(bytes);
    return bytes;
  } catch {
    return null;
  }
}

/** Real-time content of shared pages: an ordered log of Yjs updates plus one snapshot. */
export class DocumentRoom {
  /** Pages announced less than one interval ago; true when edited again since. */
  private readonly recentlyAnnounced = new Map<string, boolean>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly store: Store;
  private readonly connections: Connections;
  private readonly team: TeamRoom;

  constructor(store: Store, connections: Connections, team: TeamRoom) {
    this.store = store;
    this.connections = connections;
    this.team = team;
  }

  exists(orgId: string, documentId: string): boolean {
    return this.store.get('SELECT 1 FROM documents WHERE org_id = ? AND id = ?', orgId, documentId) !== undefined;
  }

  handle(connection: Connection, member: MemberRow, message: Message): void {
    switch (message.type) {
      case 'docSyncRequest':
        this.sync(connection, member, typeof message.sinceSeq === 'number' ? message.sinceSeq : 0);
        return;
      case 'docUpdate':
        this.update(connection, member, message);
        return;
      case 'docCompact':
        this.compact(connection, member, message);
        return;
      case 'docAwareness':
        this.connections.broadcast(connection.orgId, connection.documentId, {
          type: 'docAwarenessBroadcast',
          encryptedState: message.encryptedState,
          iv: message.iv,
          fromUserId: member.id,
        }, connection);
        return;
    }
  }

  private head(orgId: string, documentId: string): number {
    return this.store.get<{ head_seq: number }>(
      'SELECT head_seq FROM documents WHERE org_id = ? AND id = ?', orgId, documentId,
    )?.head_seq ?? 0;
  }

  private snapshot(orgId: string, documentId: string): SnapshotRow | undefined {
    return this.store.get('SELECT * FROM doc_snapshots WHERE org_id = ? AND document_id = ?', orgId, documentId);
  }

  private sync(connection: Connection, member: MemberRow, sinceSeq: number): void {
    const { orgId } = connection;
    const documentId = connection.documentId!;
    const head = this.head(orgId, documentId);
    const stored = this.snapshot(orgId, documentId);
    const snapshot = stored && sinceSeq < stored.replaces_up_to ? stored : undefined;
    let cursor = Math.max(sinceSeq, snapshot?.replaces_up_to ?? 0);
    const rows = this.store.all<UpdateRow>(
      'SELECT * FROM doc_updates WHERE org_id = ? AND document_id = ? AND sequence > ? ORDER BY sequence LIMIT ?',
      orgId, documentId, cursor, PAGE_UPDATES,
    );
    const page: UpdateRow[] = [];
    let bytes = 0;
    for (const row of rows) {
      if (page.length > 0 && bytes + row.data.length > PAGE_BYTES) break;
      page.push(row);
      bytes += row.data.length;
      cursor = row.sequence;
    }
    const writer = this.store.get<{ last_writer: string | null; updated_at: number }>(
      'SELECT last_writer, updated_at FROM documents WHERE org_id = ? AND id = ?', orgId, documentId,
    );
    this.connections.send(connection, {
      type: 'docSyncResponse',
      updates: page.map((row) => ({
        sequence: row.sequence,
        encryptedUpdate: toBase64(row.data),
        iv: '',
        senderId: row.sender_id,
        createdAt: row.created_at,
      })),
      ...(snapshot ? {
        snapshot: {
          encryptedState: toBase64(snapshot.data),
          iv: '',
          replacesUpTo: snapshot.replaces_up_to,
          createdAt: snapshot.created_at,
        },
      } : {}),
      hasMore: cursor < head,
      cursor,
      serverHead: head,
      serverHasState: head > 0,
      lastWriterUserId: head > 0 ? writer?.last_writer ?? null : null,
      lastUpdatedAt: head > 0 ? writer?.updated_at ?? null : null,
      canWrite: canWrite(member),
      canComment: canWrite(member),
    });
  }

  private update(connection: Connection, member: MemberRow, message: Message): void {
    const { orgId } = connection;
    const documentId = connection.documentId!;
    const clientUpdateId = typeof message.clientUpdateId === 'string' ? message.clientUpdateId : undefined;
    const refuse = (code: string, text: string) =>
      this.connections.send(connection, { type: 'error', code, message: text, clientUpdateId });

    if (!canWrite(member)) return refuse('document_read_only', 'Your role is read-only');
    const data = readUpdate(message.encryptedUpdate, message.iv);
    if (!data) return refuse('document_update_invalid', 'This update could not be read');

    const now = Date.now();
    const sequence = this.store.transaction(() => {
      const next = this.head(orgId, documentId) + 1;
      this.store.run('INSERT INTO doc_updates VALUES (?, ?, ?, ?, ?, ?)', orgId, documentId, next, data, member.id, now);
      this.store.run(
        'UPDATE documents SET head_seq = ?, has_content = 1, last_writer = ?, updated_at = ? WHERE org_id = ? AND id = ?',
        next, member.id, now, orgId, documentId,
      );
      return next;
    });

    if (clientUpdateId) this.connections.send(connection, { type: 'docUpdateAck', clientUpdateId, sequence });
    this.connections.broadcast(orgId, documentId, {
      type: 'docUpdateBroadcast', encryptedUpdate: toBase64(data), iv: '', senderId: member.id, sequence,
    }, connection);
    this.announceEdit(orgId, documentId);
  }

  /**
   * Fold old updates into one snapshot. The client's state is merged with the
   * rows it replaces rather than trusted to contain them, so a client that
   * missed an update cannot erase it for everyone.
   */
  private compact(connection: Connection, member: MemberRow, message: Message): void {
    const { orgId } = connection;
    const documentId = connection.documentId!;
    const upTo = message.replacesUpTo;
    const reply = (accepted: boolean, error?: { code: string; message: string }) =>
      this.connections.send(connection, {
        type: 'docCompactAck',
        ...(typeof message.clientCompactId === 'string' ? { clientCompactId: message.clientCompactId } : {}),
        accepted,
        replacesUpTo: typeof upTo === 'number' ? upTo : 0,
        ...(error ? { error } : {}),
      });

    if (!canWrite(member)) return reply(false, { code: 'document_read_only', message: 'Your role is read-only' });
    const state = readUpdate(message.encryptedState, message.iv);
    const previous = this.snapshot(orgId, documentId);
    if (!state || typeof upTo !== 'number' || !Number.isInteger(upTo) || upTo < 1
      || upTo > this.head(orgId, documentId) || upTo <= (previous?.replaces_up_to ?? 0)) {
      return reply(false, { code: 'compaction_invalid', message: 'This compaction does not match the stored document' });
    }

    const replaced = this.store.all<UpdateRow>(
      'SELECT * FROM doc_updates WHERE org_id = ? AND document_id = ? AND sequence <= ? ORDER BY sequence',
      orgId, documentId, upTo,
    );
    const merged = new Y.Doc();
    if (previous) Y.applyUpdate(merged, previous.data);
    for (const row of replaced) Y.applyUpdate(merged, row.data);
    Y.applyUpdate(merged, state);
    const data = Y.encodeStateAsUpdate(merged);
    merged.destroy();

    this.store.transaction(() => {
      this.store.run('INSERT OR REPLACE INTO doc_snapshots VALUES (?, ?, ?, ?, ?)', orgId, documentId, data, upTo, Date.now());
      this.store.run('DELETE FROM doc_updates WHERE org_id = ? AND document_id = ? AND sequence <= ?', orgId, documentId, upTo);
    });
    reply(true);
  }

  /** Typing produces many updates; the page list only needs to hear about them now and then. */
  private announceEdit(orgId: string, documentId: string): void {
    const key = `${orgId}/${documentId}`;
    if (this.recentlyAnnounced.has(key)) {
      this.recentlyAnnounced.set(key, true);
      return;
    }
    this.recentlyAnnounced.set(key, false);
    this.team.announce(orgId, documentId);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      const editedAgain = this.recentlyAnnounced.get(key);
      this.recentlyAnnounced.delete(key);
      if (editedAgain) this.announceEdit(orgId, documentId);
    }, INDEX_ANNOUNCE_INTERVAL_MS);
    this.timers.add(timer);
  }

  close(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }
}
