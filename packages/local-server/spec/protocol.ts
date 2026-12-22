/**
 * Every message and JSON body of the protocol described in ../spec.md.
 *
 * This file is self-contained and has no runtime code. The WebSocket part is the
 * subset of `packages/collab-protocol/src/{teamRoom,teamDocument}.ts` that a
 * compatible server needs. In field names, "encrypted" is historical: the values
 * are plain, and every `iv` is the empty string.
 */

// ============================================================================
// Shared
// ============================================================================

export type OrgRole = 'owner' | 'admin' | 'member' | 'viewer';
export type ProjectRole = 'project-admin' | 'project-editor' | 'project-viewer';

/** Milliseconds since 1970. */
export type EpochMs = number;
/** For example `2026-12-22T10:00:00.000Z`. */
export type IsoDate = string;
export type Base64 = string;

export interface OrgSettings {
  version: 1;
  messaging: {
    roomsEnabled: boolean;
    dmsEnabled: boolean;
    roomCreation: 'members' | 'admins';
  };
}

/** Claims the app reads from a token. The server may add others. */
export interface JwtClaims {
  /** The user id in a personal token, the member id in an organization token. */
  sub: string;
  organization_id: string;
  'https://stytch.com/organization': { organization_id: string };
  /** Seconds since 1970, as in any JWT. */
  iat: number;
  exp: number;
}

// ============================================================================
// HTTP bodies
// ============================================================================

/** Body of every response whose status is not 2xx. */
export interface HttpError {
  error: string;
}

/**
 * Fields posted to the app at the end of the browser sign-in, and the response
 * of `POST /auth/refresh`.
 */
export interface SignedIn {
  session_token: string;
  /** Personal token. */
  session_jwt: string;
  user_id: string;
  /** Personal organization id. */
  org_id: string;
  email: string;
  expires_at: IsoDate;
}

export interface Project {
  projectId: string;
  /** Pages carry this id, not `projectId`. */
  teamProjectId: string;
  gitRemoteHash: string | null;
  slug: string | null;
  name: string | null;
  /** Clonable address. Left out when unknown. */
  remoteUrl?: string;
}

/** `GET /api/teams` answers `{ teams: Team[] }`. */
export interface Team {
  orgId: string;
  name: string;
  /** Those of the primary project, null when there is none. */
  gitRemoteHash: string | null;
  teamProjectId: string | null;
  createdAt: IsoDate;
  role: OrgRole;
  membershipType: 'active_member' | 'invited_member';
  /** Primary project first. */
  projects: Project[];
  /** Both null while the person is only invited. */
  teamMemberId: string | null;
  owningPersonalOrgId: string | null;
}

/** `POST /api/teams` */
export interface CreateTeamRequest {
  name: string;
  gitRemoteHash?: string;
  remoteUrl?: string;
}

export interface CreateTeamResponse {
  orgId: string;
  name: string;
  creatorMemberId: string;
  teamMemberId: string;
  owningPersonalOrgId: string;
}

/** `POST /api/teams/{orgId}/switch` */
export interface SwitchRequest {
  sessionToken: string;
}

export interface SwitchResponse {
  sessionJwt: string;
  /** The token to use from now on: the same one, or its replacement. */
  sessionToken: string;
  /** The last three are left out for the personal organization. */
  teamMemberId?: string;
  owningPersonalOrgId?: string;
  bindingRecorded?: true;
}

/** `GET /api/teams/{orgId}/members` */
export interface MembersResponse {
  callerRole: OrgRole;
  members: Array<{
    memberId: string;
    email: string;
    name: string;
    status: 'active' | 'invited';
    role: OrgRole;
    createdAt: IsoDate;
  }>;
}

/** `POST /api/teams/{orgId}/invite` */
export interface InviteRequest {
  email: string;
  /** `member` when left out. The app can also send `guest`, which is refused. */
  role?: OrgRole;
  projectGrants?: Array<{
    teamProjectId: string;
    projectRole: ProjectRole | 'project-commenter';
  }>;
}

export interface InviteResponse {
  success: true;
  projectGrantsApplied: number;
  /** `teamProjectId`s whose requested role could not be honored. */
  projectGrantsFailed: string[];
}

/** `POST /api/teams/{orgId}/projects` */
export interface AddProjectRequest {
  name: string | null;
  gitRemoteHash?: string;
  remoteUrl?: string;
}

export interface AddProjectResponse {
  projectId: string;
  teamProjectId: string;
}

/** `GET /api/teams/{orgId}/project-access?projectId=...`; `userId` is a member id. */
export interface ProjectAccessResponse {
  grants: Array<{ userId: string; projectRole: ProjectRole }>;
}

/** `GET /api/teams/{orgId}/key-status` */
export interface KeyStatusResponse {
  mode: 'server-managed';
  dekEpoch: null;
  dekFingerprint: null;
}

// ============================================================================
// Team socket: /sync/org:{orgId}:team
// ============================================================================

export type TeamClientMessage =
  | { type: 'teamSync' }
  | { type: 'docIndexSync' }
  | { type: 'folderIndexSync' }
  | { type: 'feedbackIndexSync' }
  | DocIndexRegister
  | DocIndexUpdate
  | DocMove
  | DocTrash
  | DocRestore
  | DocIndexRemove;

export type TeamServerMessage =
  | { type: 'teamSyncResponse'; team: TeamState }
  | { type: 'docIndexSyncResponse'; documents: PageEntry[] }
  | { type: 'folderIndexSyncResponse'; folders: [] }
  | { type: 'feedbackIndexSyncResponse'; entries: [] }
  | { type: 'docIndexRegistered'; documentId: string }
  | { type: 'docIndexBroadcast'; document: PageEntry }
  | { type: 'docIndexRemoveBroadcast'; documentId: string }
  | { type: 'memberAdded'; member: Member }
  | { type: 'memberRemoved'; userId: string }
  | { type: 'memberRoleChanged'; userId: string; role: string }
  | { type: 'orgSettingsUpdated'; settings: OrgSettings }
  | TeamError;

/** What a parent id names: a page, or a tracker item this server knows nothing about. */
export type PageParentKind = 'page' | 'item';

/** Create a page, or update it when the id exists. */
export interface DocIndexRegister {
  type: 'docIndexRegister';
  documentId: string;
  /** The title, in clear. */
  encryptedTitle: string;
  titleIv: string;
  /** For example `markdown`. Opaque to the server. */
  documentType: string;
  /** The next three come together and are opaque to the server. */
  metadataVersion?: 2;
  fileExtension?: string;
  editorId?: string;
  /** A `teamProjectId`. Null or absent = the primary project. */
  projectId?: string | null;
  /** Null or absent = top level. */
  parentFolderId?: string | null;
  /** Absent = `page`. */
  parentKind?: PageParentKind;
  /** Null or absent keeps the stored order; a new page then has none. */
  sortOrder?: number | null;
}

/** Rename. */
export interface DocIndexUpdate {
  type: 'docIndexUpdate';
  documentId: string;
  encryptedTitle: string;
  titleIv: string;
  requestId?: string;
}

/** Move under another parent, or reorder under the same one. */
export interface DocMove {
  type: 'docMove';
  documentId: string;
  /** Null = top level. */
  newParentFolderId: string | null;
  parentKind?: PageParentKind;
  /** Absent: kept under the same parent, cleared under a new one. Null: cleared. */
  sortOrder?: number | null;
  requestId?: string;
}

export interface DocTrash {
  type: 'docTrash';
  documentId: string;
  trashedAt: EpochMs;
}

export interface DocRestore {
  type: 'docRestore';
  documentId: string;
}

/** Delete for good with `purge`, otherwise the same as `docTrash`. */
export interface DocIndexRemove {
  type: 'docIndexRemove';
  documentId: string;
  requestId?: string;
  purge?: true;
}

export interface TeamError {
  type: 'error';
  code: string;
  message: string;
  /** Copied from the refused message when it had one. */
  requestId?: string;
}

export interface Member {
  /** The member id. */
  userId: string;
  role: string;
  email: string | null;
}

export interface TeamState {
  metadata: {
    orgId: string;
    name: string;
    /** Those of the primary project, null when there is none. */
    gitRemoteHash: string | null;
    teamProjectId: string | null;
    createdBy: string;
    createdAt: EpochMs;
  };
  /** Active members only. */
  members: Member[];
  /** Every page, those in Trash included. */
  documents: PageEntry[];
  folders: [];
  /** What this server does. See "Capability flags" in the specification. */
  pageTree: true;
  authorWriteEcho: true;
  authorTitleEcho: true;
  settings: OrgSettings;
}

export interface PageEntry {
  documentId: string;
  /** The title, in clear. */
  encryptedTitle: string;
  titleIv: '';
  documentType: string;
  metadataVersion?: 2;
  fileExtension?: string;
  editorId?: string;
  /** Member id. */
  createdBy: string;
  createdAt: EpochMs;
  /** Changes on a new title or new content, not on a move. */
  updatedAt: EpochMs;
  projectId: string | null;
  /** Member id of whoever last changed the title or the content. */
  lastWriterUserId: string | null;
  parentFolderId: string | null;
  parentKind: PageParentKind;
  sortOrder: number | null;
  /** Null = not in Trash. */
  trashedAt: EpochMs | null;
  /** False until the first content update, then true forever. */
  hasContent: boolean;
}

// ============================================================================
// Page socket: /sync/org:{orgId}:doc:{documentId}
// ============================================================================

export type PageClientMessage =
  | { type: 'docSyncRequest'; sinceSeq: number }
  | DocUpdate
  | DocCompact
  | { type: 'docAwareness'; encryptedState: Base64; iv: string };

export type PageServerMessage =
  | DocSyncResponse
  | { type: 'docUpdateAck'; clientUpdateId: string; sequence: number }
  | DocUpdateBroadcast
  | DocCompactAck
  | { type: 'docAwarenessBroadcast'; encryptedState: Base64; iv: string; fromUserId: string }
  | PageError;

export interface DocUpdate {
  type: 'docUpdate';
  /** A Yjs update (v1 encoding). */
  encryptedUpdate: Base64;
  iv: string;
  clientUpdateId?: string;
}

/** Offer the whole document state to replace every update up to `replacesUpTo`. */
export interface DocCompact {
  type: 'docCompact';
  encryptedState: Base64;
  iv: string;
  replacesUpTo: number;
  clientCompactId?: string;
}

export interface DocSyncResponse {
  type: 'docSyncResponse';
  /** In sequence order, all after the snapshot and after `sinceSeq`. */
  updates: Array<{
    sequence: number;
    encryptedUpdate: Base64;
    iv: '';
    /** Member id. */
    senderId: string;
    createdAt: EpochMs;
  }>;
  /** Only when `sinceSeq` is lower than its `replacesUpTo`. */
  snapshot?: {
    encryptedState: Base64;
    iv: '';
    replacesUpTo: number;
    createdAt: EpochMs;
  };
  /** True: the app asks again from `cursor`. */
  hasMore: boolean;
  cursor: number;
  /** Highest sequence ever given out on this page. */
  serverHead: number;
  /** False only for a page nobody ever wrote to. */
  serverHasState: boolean;
  lastWriterUserId: string | null;
  lastUpdatedAt: EpochMs | null;
  canWrite: boolean;
  canComment: boolean;
}

export interface DocUpdateBroadcast {
  type: 'docUpdateBroadcast';
  encryptedUpdate: Base64;
  iv: '';
  /** Member id. */
  senderId: string;
  sequence: number;
}

export interface DocCompactAck {
  type: 'docCompactAck';
  clientCompactId?: string;
  accepted: boolean;
  replacesUpTo: number;
  error?: { code: string; message: string };
}

export interface PageError {
  type: 'error';
  code: string;
  message: string;
  /** Copied from the refused `docUpdate` when it had one. */
  clientUpdateId?: string;
}
