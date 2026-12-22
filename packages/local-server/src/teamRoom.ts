import { type Connection, type Connections, CLOSE_ACCESS_REVOKED } from './connections.ts';
import { type MemberRow, type Store, canWrite } from './store.ts';

interface DocumentRow {
  id: string;
  project_id: string | null;
  title: string;
  document_type: string;
  metadata_version: number | null;
  file_extension: string | null;
  editor_id: string | null;
  parent_id: string | null;
  parent_kind: 'page' | 'item';
  sort_order: number | null;
  trashed_at: number | null;
  has_content: number;
  created_by: string;
  last_writer: string | null;
  created_at: number;
  updated_at: number;
}

class Refusal extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type Message = Record<string, unknown> & { type: string };

const MAX_FIELD_LENGTH = 10_000;

function text(message: Message, field: string): string {
  const value = message[field];
  if (typeof value !== 'string' || !value || value.length > MAX_FIELD_LENGTH) {
    throw new Refusal('invalid_message', `${field} is missing or not valid`);
  }
  return value;
}

function optionalText(message: Message, field: string): string | null {
  return message[field] == null ? null : text(message, field);
}

function optionalNumber(message: Message, field: string): number | null {
  const value = message[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Messaging is not implemented here, so the app is told to hide it. */
export const DEFAULT_SETTINGS = {
  version: 1,
  messaging: { roomsEnabled: false, dmsEnabled: false, roomCreation: 'admins' },
};

/** Member list and shared page index of one organization. */
export class TeamRoom {
  private readonly store: Store;
  private readonly connections: Connections;

  constructor(store: Store, connections: Connections) {
    this.store = store;
    this.connections = connections;
  }

  handle(connection: Connection, member: MemberRow, message: Message): void {
    try {
      this.dispatch(connection, member, message);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      this.connections.send(connection, {
        type: 'error',
        code: error.code,
        message: error.message,
        ...(typeof message.requestId === 'string' ? { requestId: message.requestId } : {}),
      });
    }
  }

  /** Tell every open client that one page's index row changed. */
  announce(orgId: string, documentId: string, except?: Connection): void {
    const row = this.find(orgId, documentId);
    if (row) this.broadcast(orgId, { type: 'docIndexBroadcast', document: this.entry(row) }, except);
  }

  private dispatch(connection: Connection, member: MemberRow, message: Message): void {
    const { orgId } = connection;
    switch (message.type) {
      case 'teamSync':
        this.connections.send(connection, { type: 'teamSyncResponse', team: this.snapshot(orgId) });
        return;
      case 'docIndexSync':
        this.connections.send(connection, { type: 'docIndexSyncResponse', documents: this.documents(orgId) });
        return;
      case 'folderIndexSync':
        this.connections.send(connection, { type: 'folderIndexSyncResponse', folders: [] });
        return;
      case 'feedbackIndexSync':
        this.connections.send(connection, { type: 'feedbackIndexSyncResponse', entries: [] });
        return;
    }

    const write = this.writers[message.type];
    if (!write) throw new Refusal('unsupported', `${message.type} is not supported by this server`);
    if (!canWrite(member)) throw new Refusal('forbidden', 'Your role is read-only');
    this.store.transaction(() => write(connection, member, message)).forEach((notify) => notify());
  }

  /** Each write returns what to send once its transaction is committed. */
  private readonly writers: Record<string, (c: Connection, m: MemberRow, message: Message) => Array<() => void>> = {
    docIndexRegister: (connection, member, message) => {
      const { orgId } = connection;
      const id = text(message, 'documentId');
      const parentId = optionalText(message, 'parentFolderId');
      const parentKind = message.parentKind === 'item' ? 'item' : 'page';
      const sortOrder = optionalNumber(message, 'sortOrder');
      const existing = this.find(orgId, id);
      if (parentId !== existing?.parent_id) this.assertParent(orgId, id, parentId, parentKind);
      const now = Date.now();
      // Registering again is how clients retry, so it updates the row and keeps its order.
      this.store.run(
        `INSERT INTO documents (org_id, id, project_id, title, document_type, metadata_version, file_extension,
           editor_id, parent_id, parent_kind, sort_order, created_by, last_writer, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (org_id, id) DO UPDATE SET title = excluded.title, document_type = excluded.document_type,
           metadata_version = excluded.metadata_version, file_extension = excluded.file_extension,
           editor_id = excluded.editor_id, parent_id = excluded.parent_id, parent_kind = excluded.parent_kind,
           sort_order = coalesce(excluded.sort_order, sort_order), last_writer = excluded.last_writer,
           updated_at = excluded.updated_at`,
        orgId, id,
        optionalText(message, 'projectId') ?? this.store.projects(orgId)[0]?.team_project_id ?? null,
        this.title(message), text(message, 'documentType'),
        message.metadataVersion === 2 ? 2 : null,
        optionalText(message, 'fileExtension'), optionalText(message, 'editorId'),
        parentId, parentKind, sortOrder, member.id, member.id, now, now,
      );
      return [
        () => this.connections.send(connection, { type: 'docIndexRegistered', documentId: id }),
        () => this.announce(orgId, id, connection),
      ];
    },
    docIndexUpdate: (connection, member, message) => this.change(connection, message, () => {
      this.store.run(
        'UPDATE documents SET title = ?, last_writer = ?, updated_at = ? WHERE org_id = ? AND id = ?',
        this.title(message), member.id, Date.now(), connection.orgId, text(message, 'documentId'),
      );
    }),
    docTrash: (connection, _member, message) => this.change(connection, message, () => {
      this.setTrashed(connection.orgId, text(message, 'documentId'), optionalNumber(message, 'trashedAt') ?? Date.now());
    }),
    docRestore: (connection, _member, message) => this.change(connection, message, () => {
      this.setTrashed(connection.orgId, text(message, 'documentId'), null);
    }),
    docMove: (connection, _member, message) => this.change(connection, message, (row) => {
      const parentId = optionalText(message, 'newParentFolderId');
      const parentKind = parentId && message.parentKind === 'item' ? 'item' : 'page';
      const sameParent = parentId === row.parent_id && parentKind === row.parent_kind;
      if (!sameParent) this.assertParent(connection.orgId, row.id, parentId, parentKind);
      const sortOrder = message.sortOrder === undefined && sameParent ? row.sort_order : optionalNumber(message, 'sortOrder');
      this.store.run(
        'UPDATE documents SET parent_id = ?, parent_kind = ?, sort_order = ? WHERE org_id = ? AND id = ?',
        parentId, parentKind, sortOrder, connection.orgId, row.id,
      );
    }),
    docIndexRemove: (connection, member, message) => {
      const { orgId } = connection;
      // Only an explicit purge of a page already in Trash deletes its content.
      if (message.purge !== true) return this.writers.docTrash(connection, member, message);
      const id = text(message, 'documentId');
      const row = this.find(orgId, id);
      if (!row) return [() => this.broadcast(orgId, { type: 'docIndexRemoveBroadcast', documentId: id })];
      if (row.trashed_at === null) throw new Refusal('not_in_trash', 'Move the page to Trash first');
      const children = this.store.all<{ id: string }>(
        "SELECT id FROM documents WHERE org_id = ? AND parent_id = ? AND parent_kind = 'page'", orgId, id,
      );
      this.store.run(
        "UPDATE documents SET parent_id = ?, parent_kind = ? WHERE org_id = ? AND parent_id = ? AND parent_kind = 'page'",
        row.parent_id, row.parent_kind, orgId, id,
      );
      this.store.run('DELETE FROM documents WHERE org_id = ? AND id = ?', orgId, id);
      return [
        ...children.map((child) => () => this.announce(orgId, child.id)),
        () => this.broadcast(orgId, { type: 'docIndexRemoveBroadcast', documentId: id }),
        () => this.connections.closeWhere((c) => c.orgId === orgId && c.documentId === id, CLOSE_ACCESS_REVOKED),
      ];
    },
  };

  private change(connection: Connection, message: Message, apply: (row: DocumentRow) => void): Array<() => void> {
    const id = text(message, 'documentId');
    const row = this.find(connection.orgId, id);
    if (!row) throw new Refusal('document_not_found', 'This page no longer exists');
    apply(row);
    // The author waits for its own echo to confirm the write.
    return [() => this.announce(connection.orgId, id)];
  }

  private title(message: Message): string {
    // A non-empty iv marks ciphertext from a retired protocol that nobody could read back.
    if (message.titleIv) throw new Refusal('encrypted_title', 'Client-encrypted titles are not supported');
    return text(message, 'encryptedTitle');
  }

  private setTrashed(orgId: string, id: string, at: number | null): void {
    this.store.run('UPDATE documents SET trashed_at = ? WHERE org_id = ? AND id = ?', at, orgId, id);
  }

  private assertParent(orgId: string, id: string, parentId: string | null, kind: 'page' | 'item'): void {
    // The team room cannot see tracker items, so an item parent is taken as given.
    if (!parentId || kind === 'item') return;
    const parent = this.find(orgId, parentId);
    if (!parent || parent.trashed_at !== null) throw new Refusal('folder_not_found', 'The parent page does not exist');
    for (let ancestor: DocumentRow | undefined = parent; ancestor;) {
      if (ancestor.id === id) throw new Refusal('folder_cycle', 'A page cannot move under itself');
      ancestor = ancestor.parent_id && ancestor.parent_kind === 'page' ? this.find(orgId, ancestor.parent_id) : undefined;
    }
  }

  private find(orgId: string, id: string): DocumentRow | undefined {
    return this.store.get('SELECT * FROM documents WHERE org_id = ? AND id = ?', orgId, id);
  }

  private broadcast(orgId: string, message: object, except?: Connection): void {
    this.connections.broadcast(orgId, null, message, except);
  }

  private documents(orgId: string): object[] {
    return this.store.all<DocumentRow>('SELECT * FROM documents WHERE org_id = ? ORDER BY created_at', orgId)
      .map((row) => this.entry(row));
  }

  private snapshot(orgId: string): object {
    const org = this.store.org(orgId)!;
    const primary = this.store.projects(orgId)[0];
    return {
      metadata: {
        orgId,
        name: org.name,
        gitRemoteHash: primary?.git_remote_hash ?? null,
        teamProjectId: primary?.team_project_id ?? null,
        createdBy: org.created_by,
        createdAt: org.created_at,
      },
      members: this.store.members(orgId).filter((member) => member.active)
        .map((member) => ({ userId: member.id, role: member.role, email: member.email })),
      documents: this.documents(orgId),
      folders: [],
      // Pages nest under pages, and authors get their own writes echoed back as confirmation.
      pageTree: true,
      authorWriteEcho: true,
      authorTitleEcho: true,
      settings: org.settings ? JSON.parse(org.settings) : DEFAULT_SETTINGS,
    };
  }

  private entry(row: DocumentRow): object {
    return {
      documentId: row.id,
      encryptedTitle: row.title,
      titleIv: '',
      documentType: row.document_type,
      ...(row.metadata_version === 2
        ? { metadataVersion: 2, fileExtension: row.file_extension ?? undefined, editorId: row.editor_id ?? undefined }
        : {}),
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      projectId: row.project_id,
      lastWriterUserId: row.last_writer,
      parentFolderId: row.parent_id,
      parentKind: row.parent_kind,
      sortOrder: row.sort_order,
      trashedAt: row.trashed_at,
      hasContent: row.has_content === 1,
    };
  }
}
