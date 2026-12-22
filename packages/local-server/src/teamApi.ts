import type { Auth, Identity } from './auth.ts';
import { type Connections, CLOSE_REMOVED_FROM_TEAM } from './connections.ts';
import { type MemberRow, type ProjectRow, type Store, type UserRow, isAdmin, newId } from './store.ts';
import { DEFAULT_SETTINGS } from './teamRoom.ts';

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Body = Record<string, unknown>;

// 'guest' is left out: it means access to chosen projects only, which this server does not enforce.
export const ROLES = ['owner', 'admin', 'member', 'viewer'];

function requiredText(body: Body, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || !value.trim() || value.length > 500) throw new HttpError(400, `${field} is required`);
  return value.trim();
}

const optionalText = (body: Body, field: string): string | null => (body[field] == null ? null : requiredText(body, field));

function requiredRole(value: unknown): string {
  if (typeof value !== 'string' || !ROLES.includes(value)) {
    throw new HttpError(400, `This server supports these roles: ${ROLES.join(', ')}`);
  }
  return value;
}

/** Organizations, members, projects and invitations. */
export class TeamApi {
  private readonly store: Store;
  private readonly auth: Auth;
  private readonly connections: Connections;

  constructor(store: Store, auth: Auth, connections: Connections) {
    this.store = store;
    this.auth = auth;
    this.connections = connections;
  }

  handle(method: string, path: string[], query: URLSearchParams, identity: Identity, body: Body): object {
    const [orgId, section, target] = path;
    if (!orgId) {
      if (method === 'GET') return this.list(identity);
      if (method === 'POST') return this.create(identity, body);
      throw new HttpError(405, 'Method not allowed');
    }
    // The one call made before holding a token for this organization.
    if (section === 'switch' && method === 'POST') return this.switchOrg(orgId, identity, body);

    const member = identity.orgId === orgId ? this.store.member(orgId, identity.sub) : undefined;
    if (!member?.active) throw new HttpError(403, 'You are not a member of this organization');
    const adminOnly = () => {
      if (!isAdmin(member)) throw new HttpError(403, 'Only an organization admin can do this');
    };

    switch (`${method} ${section ?? ''}`) {
      case 'PUT ':
        adminOnly();
        return { orgId, name: this.renameOrg(orgId, body.name) };
      case 'DELETE ':
        adminOnly();
        this.deleteOrg(orgId);
        return { deleted: true };
      case 'GET members':
        return {
          callerRole: member.role,
          members: this.store.members(orgId).map((row) => ({
            memberId: row.id,
            email: row.email,
            name: '',
            status: row.active ? 'active' : 'invited',
            role: row.role,
            createdAt: new Date(row.created_at).toISOString(),
          })),
        };
      case 'POST invite':
        adminOnly();
        return this.invite(orgId, body);
      case 'PUT members':
        adminOnly();
        return this.changeRole(orgId, target, requiredRole(body.role));
      case 'DELETE members':
        if (target !== member.id) adminOnly();
        return this.removeMember(orgId, target);
      case 'GET projects':
        return { projects: this.projects(orgId) };
      case 'POST projects':
        adminOnly();
        // An organization made on the admin page starts without a project.
        return this.addProject(orgId, body, this.store.projects(orgId).length === 0);
      case 'PUT project-identity':
      case 'DELETE project-identity':
        adminOnly();
        this.store.run(
          'UPDATE projects SET git_remote_hash = ? WHERE org_id = ? AND is_primary = 1',
          method === 'PUT' ? requiredText(body, 'gitRemoteHash') : null, orgId,
        );
        return { success: true };
      case 'GET project-access':
        adminOnly();
        // There are no per-project grants: every active member reaches every project.
        return {
          grants: this.store.members(orgId).filter((row) => row.active)
            .map((row) => ({ userId: row.id, projectRole: projectRole(row) })),
        };
      case 'GET settings':
        return { settings: this.settings(orgId) };
      case 'PUT settings':
        adminOnly();
        this.store.run('UPDATE orgs SET settings = ? WHERE id = ?', JSON.stringify(body), orgId);
        this.connections.broadcast(orgId, null, { type: 'orgSettingsUpdated', settings: body });
        return { settings: body };
      case 'GET conversations':
        return { conversations: [] };
      case 'GET key-status':
        return { mode: 'server-managed', dekEpoch: null, dekFingerprint: null };
      case 'POST set-key-custody-mode':
        adminOnly();
        if (body.mode !== 'server-managed') throw new HttpError(400, 'Only server-managed is supported');
        return { mode: 'server-managed' };
      default:
        throw new HttpError(501, `Not supported by this server yet: ${section ?? method}`);
    }
  }

  /** Delete one's own account. Refused while it is the only admin of an organization that has other members. */
  deleteAccount(identity: Identity): object {
    const { user } = identity;
    if (identity.orgId !== user.personal_org_id) throw new HttpError(403, 'Use a personal session');
    const memberships = this.membershipsOf(user);
    this.store.transaction(() => {
      for (const membership of memberships) {
        const others = this.store.members(membership.org_id).filter((row) => row.active && row.id !== membership.id);
        if (membership.active && others.length > 0) this.assertAnotherAdmin(membership);
        this.store.run('DELETE FROM members WHERE id = ?', membership.id);
        if (membership.active && others.length === 0) this.store.run('DELETE FROM orgs WHERE id = ?', membership.org_id);
      }
      this.store.run('DELETE FROM users WHERE id = ?', user.id);
    });
    const ids = new Set(memberships.map((membership) => membership.id));
    this.connections.closeWhere((c) => ids.has(c.memberId), CLOSE_REMOVED_FROM_TEAM);
    return { deleted: true };
  }

  // The methods below also serve the admin page. It can always repair an organization,
  // so unlike the app it may leave one without an admin or without anyone.

  /** Delete an account but keep its organizations and their pages. */
  deleteUser(user: UserRow): void {
    const memberships = this.membershipsOf(user);
    this.store.run('DELETE FROM users WHERE id = ?', user.id);
    for (const membership of memberships) this.dropMember(membership);
  }

  createOrg(requestedName: unknown): string {
    const name = requiredText({ name: requestedName }, 'name');
    this.store.run('INSERT INTO orgs VALUES (?, ?, ?, ?, NULL)', newId('organization'), name, 'admin-page', Date.now());
    return name;
  }

  renameOrg(orgId: string, requestedName: unknown): string {
    const name = requiredText({ name: requestedName }, 'name');
    this.store.run('UPDATE orgs SET name = ? WHERE id = ?', name, orgId);
    return name;
  }

  deleteOrg(orgId: string): void {
    this.store.run('DELETE FROM orgs WHERE id = ?', orgId);
    this.connections.closeWhere((c) => c.orgId === orgId, CLOSE_REMOVED_FROM_TEAM);
  }

  setRole(member: MemberRow, requestedRole: unknown): string {
    const role = requiredRole(requestedRole);
    this.store.run('UPDATE members SET role = ? WHERE id = ?', role, member.id);
    this.connections.broadcast(member.org_id, null, { type: 'memberRoleChanged', userId: member.id, role });
    return role;
  }

  dropMember(member: MemberRow): void {
    this.store.run('DELETE FROM members WHERE id = ?', member.id);
    this.connections.closeWhere((c) => c.orgId === member.org_id && c.memberId === member.id, CLOSE_REMOVED_FROM_TEAM);
    this.connections.broadcast(member.org_id, null, { type: 'memberRemoved', userId: member.id });
  }

  /** Put someone straight into an organization, accepting any invitation they had. */
  addMember(orgId: string, email: string, requestedRole: unknown): void {
    const role = requiredRole(requestedRole);
    const existing = this.store.memberByEmail(orgId, email);
    if (existing?.active) throw new HttpError(409, 'This person is already in the organization');
    const id = existing?.id ?? newId('member');
    if (existing) this.store.run('UPDATE members SET active = 1, role = ? WHERE id = ?', role, id);
    else this.store.run('INSERT INTO members VALUES (?, ?, ?, ?, 1, ?)', id, orgId, email, role, Date.now());
    this.connections.broadcast(orgId, null, { type: 'memberAdded', member: { userId: id, role, email } });
  }

  private membershipsOf(user: UserRow): MemberRow[] {
    return this.store.all('SELECT * FROM members WHERE email = ?', user.email);
  }

  private list({ user }: Identity): object {
    const memberships = this.store.all<MemberRow>('SELECT * FROM members WHERE email = ? ORDER BY created_at', user.email);
    return {
      teams: memberships.map((member) => {
        const org = this.store.org(member.org_id)!;
        const projects = this.projects(org.id);
        return {
          orgId: org.id,
          name: org.name,
          gitRemoteHash: projects[0]?.gitRemoteHash ?? null,
          teamProjectId: projects[0]?.teamProjectId ?? null,
          createdAt: new Date(org.created_at).toISOString(),
          role: member.role,
          membershipType: member.active ? 'active_member' : 'invited_member',
          projects,
          // An invitation is not a binding yet; accepting it goes through `switch`.
          teamMemberId: member.active ? member.id : null,
          owningPersonalOrgId: member.active ? user.personal_org_id : null,
        };
      }),
    };
  }

  private create({ user }: Identity, body: Body): object {
    const name = requiredText(body, 'name');
    const orgId = newId('organization');
    const memberId = newId('member');
    this.store.transaction(() => {
      const now = Date.now();
      this.store.run('INSERT INTO orgs VALUES (?, ?, ?, ?, NULL)', orgId, name, memberId, now);
      this.store.run('INSERT INTO members VALUES (?, ?, ?, ?, 1, ?)', memberId, orgId, user.email, 'admin', now);
      this.addProject(orgId, { ...body, name: null }, true);
    });
    return { orgId, name, creatorMemberId: memberId, teamMemberId: memberId, owningPersonalOrgId: user.personal_org_id };
  }

  /** Trade a session for a token scoped to one organization. Doing so accepts a pending invitation. */
  private switchOrg(orgId: string, { user }: Identity, body: Body): object {
    const sessionToken = requiredText(body, 'sessionToken');
    const session = this.auth.refreshSession(sessionToken);
    if (session?.user.id !== user.id) throw new HttpError(401, 'Session expired');
    if (orgId === user.personal_org_id) {
      return { sessionJwt: this.auth.personalJwt(user), sessionToken };
    }
    const member = this.store.memberByEmail(orgId, user.email);
    if (!member) throw new HttpError(403, 'You are not a member of this organization');
    if (!member.active) {
      this.store.run('UPDATE members SET active = 1 WHERE id = ?', member.id);
      this.connections.broadcast(orgId, null, {
        type: 'memberAdded', member: { userId: member.id, role: member.role, email: member.email },
      });
    }
    return {
      sessionJwt: this.auth.issueJwt(user, member.id, orgId),
      sessionToken,
      teamMemberId: member.id,
      owningPersonalOrgId: user.personal_org_id,
      bindingRecorded: true,
    };
  }

  private invite(orgId: string, body: Body): object {
    const email = requiredText(body, 'email').toLowerCase();
    const role = requiredRole(body.role ?? 'member');
    const added = this.store.run(
      'INSERT OR IGNORE INTO members VALUES (?, ?, ?, ?, 0, ?)', newId('member'), orgId, email, role, Date.now(),
    );
    if (!added) throw new HttpError(409, 'This person is already in the organization or already invited');
    // Membership already covers every project. A narrower or wider grant than that cannot be honored, so say so.
    const grants = (Array.isArray(body.projectGrants) ? body.projectGrants : []) as Array<{
      teamProjectId: string; projectRole: string;
    }>;
    const effective = projectRole({ role } as MemberRow);
    const failed = grants.filter((grant) => grant.projectRole !== effective).map((grant) => grant.teamProjectId);
    return { success: true, projectGrantsApplied: grants.length - failed.length, projectGrantsFailed: failed };
  }

  private changeRole(orgId: string, memberId: string | undefined, role: string): object {
    const member = this.requireMember(orgId, memberId);
    if (!['owner', 'admin'].includes(role)) this.assertAnotherAdmin(member);
    this.setRole(member, role);
    return { success: true };
  }

  private removeMember(orgId: string, memberId: string | undefined): object {
    const member = this.requireMember(orgId, memberId);
    this.assertAnotherAdmin(member);
    this.dropMember(member);
    return { success: true };
  }

  private requireMember(orgId: string, memberId: string | undefined): MemberRow {
    const member = memberId && this.store.member(orgId, memberId);
    if (!member) throw new HttpError(404, 'Member not found');
    return member;
  }

  /** An organization without an admin could never be managed again. */
  private assertAnotherAdmin(member: MemberRow): void {
    if (!member.active || !isAdmin(member)) return;
    const others = this.store.members(member.org_id).some((row) => row.active && isAdmin(row) && row.id !== member.id);
    if (!others) throw new HttpError(409, 'Make someone else an admin first');
  }

  private addProject(orgId: string, body: Body, primary: boolean): object {
    const projectId = newId('project');
    const teamProjectId = newId('tracker');
    this.store.run(
      'INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      projectId, orgId, teamProjectId, optionalText(body, 'name'), optionalText(body, 'gitRemoteHash'),
      optionalText(body, 'remoteUrl'), primary ? 1 : 0, Date.now(),
    );
    return { projectId, teamProjectId };
  }

  private projects(orgId: string) {
    return this.store.projects(orgId).map((row: ProjectRow) => ({
      projectId: row.id,
      teamProjectId: row.team_project_id,
      gitRemoteHash: row.git_remote_hash,
      slug: null,
      name: row.name,
      ...(row.remote_url ? { remoteUrl: row.remote_url } : {}),
    }));
  }

  private settings(orgId: string): unknown {
    const { settings } = this.store.org(orgId)!;
    return settings ? JSON.parse(settings) : DEFAULT_SETTINGS;
  }
}

function projectRole(member: MemberRow): string {
  if (isAdmin(member)) return 'project-admin';
  return member.role === 'viewer' ? 'project-viewer' : 'project-editor';
}
