import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  personal_org_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  settings TEXT
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  team_project_id TEXT NOT NULL UNIQUE,
  name TEXT,
  git_remote_hash TEXT,
  remote_url TEXT,
  is_primary INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL,
  active INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (org_id, email)
);
CREATE TABLE IF NOT EXISTS documents (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  project_id TEXT,
  title TEXT NOT NULL,
  document_type TEXT NOT NULL,
  metadata_version INTEGER,
  file_extension TEXT,
  editor_id TEXT,
  parent_id TEXT,
  parent_kind TEXT NOT NULL DEFAULT 'page',
  sort_order REAL,
  trashed_at INTEGER,
  has_content INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  last_writer TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  head_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, id)
);
CREATE TABLE IF NOT EXISTS doc_updates (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  data BLOB NOT NULL,
  sender_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, document_id, sequence),
  FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS doc_snapshots (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  data BLOB NOT NULL,
  replaces_up_to INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, document_id),
  FOREIGN KEY (org_id, document_id) REFERENCES documents(org_id, id) ON DELETE CASCADE
);
`;

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  personal_org_id: string;
}

export interface OrgRow {
  id: string;
  name: string;
  created_by: string;
  created_at: number;
  settings: string | null;
}

export interface ProjectRow {
  id: string;
  team_project_id: string;
  name: string | null;
  git_remote_hash: string | null;
  remote_url: string | null;
}

export interface MemberRow {
  id: string;
  org_id: string;
  email: string;
  role: string;
  active: number;
  created_at: number;
}

export const newId = (kind: string): string => `${kind}-${randomUUID()}`;

export const isAdmin = (member: MemberRow): boolean => member.role === 'admin' || member.role === 'owner';
export const canWrite = (member: MemberRow): boolean => member.role !== 'viewer';

/** One SQLite file holds everything the server knows. */
export class Store {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dataDir, 'nimbalyst-server.db'));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** A random value minted on first use and kept with the data. */
  secret(key: string, bytes: number): string {
    this.run('INSERT OR IGNORE INTO config VALUES (?, ?)', key, randomBytes(bytes).toString('base64url'));
    return this.get<{ value: string }>('SELECT value FROM config WHERE key = ?', key)!.value;
  }

  userByEmail(email: string): UserRow | undefined {
    return this.get('SELECT * FROM users WHERE email = ?', email);
  }

  userById(id: string): UserRow | undefined {
    return this.get('SELECT * FROM users WHERE id = ?', id);
  }

  org(id: string): OrgRow | undefined {
    return this.get('SELECT * FROM orgs WHERE id = ?', id);
  }

  projects(orgId: string): ProjectRow[] {
    return this.all('SELECT * FROM projects WHERE org_id = ? ORDER BY is_primary DESC, created_at', orgId);
  }

  member(orgId: string, memberId: string): MemberRow | undefined {
    return this.get('SELECT * FROM members WHERE org_id = ? AND id = ?', orgId, memberId);
  }

  memberByEmail(orgId: string, email: string): MemberRow | undefined {
    return this.get('SELECT * FROM members WHERE org_id = ? AND email = ?', orgId, email);
  }

  members(orgId: string): MemberRow[] {
    return this.all('SELECT * FROM members WHERE org_id = ? ORDER BY created_at', orgId);
  }
}
