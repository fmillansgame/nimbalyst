import type { ServerResponse } from 'node:http';
import { type Auth, MIN_PASSWORD_LENGTH, SignInError } from './auth.ts';
import { escapeHtml, sendPage } from './page.ts';
import type { MemberRow, OrgRow, Store, UserRow } from './store.ts';
import { HttpError, ROLES, type TeamApi } from './teamApi.ts';

const COOKIE = 'nimbalyst_admin';

export interface AdminRequest {
  method: string;
  path: string;
  form: URLSearchParams;
  cookies: string;
  client: string;
}

const alert = (message?: string): string => (message ? `<p role="alert">${escapeHtml(message)}</p>` : '');
const options = (entries: Array<[value: string, label: string]>, selected?: string): string =>
  entries.map(([value, label]) =>
    `<option value="${escapeHtml(value)}"${value === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('');
const roleSelect = (selected = 'member'): string =>
  `<select name="role" aria-label="Role">${options(ROLES.map((role) => [role, role]), selected)}</select>`;
const hidden = (name: string, value: string): string => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;

/** Plain HTML forms with which the person running the server manages accounts and organizations. */
export class AdminPage {
  private readonly store: Store;
  private readonly auth: Auth;
  private readonly teamApi: TeamApi;

  constructor(store: Store, auth: Auth, teamApi: TeamApi) {
    this.store = store;
    this.auth = auth;
    this.teamApi = teamApi;
  }

  async handle(request: AdminRequest, response: ServerResponse): Promise<void> {
    const { form } = request;
    const action = `${request.method} ${request.path}`;
    if (action === 'POST /admin/login') {
      try {
        const token = this.auth.signInAdmin(form.get('password') ?? '', request.client);
        // SameSite=Strict keeps other websites from submitting these forms with the cookie.
        response.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/admin; HttpOnly; SameSite=Strict`);
        response.writeHead(303, { Location: '/admin' }).end();
      } catch (error) {
        if (!(error instanceof SignInError)) throw error;
        this.sendSignIn(response, 400, error.message);
      }
      return;
    }
    const token = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(request.cookies)?.[1];
    if (!token || !this.auth.isAdminSession(token)) return this.sendSignIn(response, 401);

    try {
      switch (action) {
        case 'GET /admin':
          return this.sendUsers(response, 200);
        case 'POST /admin/users/add':
          return this.sendUsers(response, 200, await this.addUser(form));
        case 'POST /admin/users/password': {
          const user = this.requireUser(form);
          const password = await this.auth.resetPassword(user.email, form.get('password') ?? '');
          return this.sendUsers(response, 200, `New password for ${user.email}: ${password}`);
        }
        case 'POST /admin/users/organization': {
          const user = this.requireUser(form);
          const org = this.requireOrg(form);
          this.teamApi.addMember(org.id, user.email, form.get('role'));
          return this.sendUsers(response, 200, `${user.email} was added to ${org.name}.`);
        }
        case 'POST /admin/users/delete': {
          const user = this.requireUser(form);
          if (form.get('confirmed') !== 'yes') {
            return this.sendConfirmation(response, request.path, hidden('user', user.id), user.email,
              'The account will be deleted. Its organizations and their pages stay.');
          }
          this.teamApi.deleteUser(user);
          return this.sendUsers(response, 200, `${user.email} was deleted.`);
        }
        case 'POST /admin/organizations/add':
          return this.sendUsers(response, 200, `${this.teamApi.createOrg(form.get('name'))} was created.`);
        case 'POST /admin/organizations/rename': {
          const org = this.requireOrg(form);
          return this.sendUsers(response, 200, `${org.name} is now called ${this.teamApi.renameOrg(org.id, form.get('name'))}.`);
        }
        case 'POST /admin/organizations/delete': {
          const org = this.requireOrg(form);
          if (form.get('confirmed') !== 'yes') {
            const { pages } = this.store.get<{ pages: number }>('SELECT COUNT(*) AS pages FROM documents WHERE org_id = ?', org.id)!;
            return this.sendConfirmation(response, request.path, hidden('organization', org.id), org.name,
              `Everyone loses access and its shared pages are deleted (${pages}). The accounts stay.`);
          }
          this.teamApi.deleteOrg(org.id);
          return this.sendUsers(response, 200, `${org.name} was deleted.`);
        }
        case 'POST /admin/members/role': {
          const member = this.requireMember(form);
          return this.sendUsers(response, 200, `${member.email} is now ${this.teamApi.setRole(member, form.get('role'))}.`);
        }
        case 'POST /admin/members/remove': {
          const member = this.requireMember(form);
          this.teamApi.dropMember(member);
          return this.sendUsers(response, 200, `${member.email} was removed from the organization.`);
        }
      }
    } catch (error) {
      if (error instanceof SignInError) return this.sendUsers(response, 400, undefined, error.message);
      if (error instanceof HttpError) return this.sendUsers(response, error.status, undefined, error.message);
      throw error;
    }
    throw new HttpError(404, 'Not found');
  }

  private async addUser(form: URLSearchParams): Promise<string> {
    // Checked first, so a bad choice does not leave a half-configured account behind.
    const orgs = form.getAll('organization').map((id) => this.requireOrg(id));
    const { user, password } = await this.auth.createUser(form.get('email') ?? '', form.get('password') ?? '');
    for (const org of orgs) this.teamApi.addMember(org.id, user.email, form.get('role'));
    return `${user.email} was added. Password: ${password}`;
  }

  private requireUser(form: URLSearchParams): UserRow {
    const user = this.store.userById(form.get('user') ?? '');
    if (!user) throw new HttpError(404, 'This account no longer exists');
    return user;
  }

  private requireOrg(from: URLSearchParams | string): OrgRow {
    const org = this.store.org(typeof from === 'string' ? from : from.get('organization') ?? '');
    if (!org) throw new HttpError(404, 'This organization no longer exists');
    return org;
  }

  private requireMember(form: URLSearchParams): MemberRow {
    const member = this.store.get<MemberRow>('SELECT * FROM members WHERE id = ?', form.get('member') ?? '');
    if (!member) throw new HttpError(404, 'This person is no longer in the organization');
    return member;
  }

  private sendSignIn(response: ServerResponse, status: number, error?: string): void {
    sendPage(response, status, `<h1>Administration</h1>${alert(error)}
<form method="post" action="/admin/login">
<label>Admin password<input name="password" type="password" autocomplete="current-password" required autofocus></label>
<button>Sign in</button></form>`, "'self'");
  }

  private sendConfirmation(response: ServerResponse, action: string, target: string, name: string, consequence: string): void {
    sendPage(response, 200, `<h1>Delete ${escapeHtml(name)}?</h1>
<p>${escapeHtml(consequence)} This cannot be undone.</p>
<form method="post" action="${action}">${target}${hidden('confirmed', 'yes')}<button>Delete</button> <a href="/admin">Cancel</a></form>`, "'self'");
  }

  private sendUsers(response: ServerResponse, status: number, notice?: string, error?: string): void {
    const users = this.store.all<UserRow>('SELECT * FROM users ORDER BY email');
    const orgs = this.store.all<OrgRow>('SELECT * FROM orgs ORDER BY name');
    const orgNames = new Map(orgs.map((org) => [org.id, org.name]));
    const passwordInput = `<input name="password" autocomplete="off" minlength="${MIN_PASSWORD_LENGTH}" placeholder="Empty: generate one" aria-label="New password">`;

    const rows = users.map((user) => {
      const id = hidden('user', user.id);
      const memberships = this.store.all<MemberRow>('SELECT * FROM members WHERE email = ? ORDER BY created_at', user.email);
      const active = new Set(memberships.filter((member) => member.active).map((member) => member.org_id));
      const joinable = orgs.filter((org) => !active.has(org.id));
      const labels = memberships.map((member) => `${orgNames.get(member.org_id)} (${member.role}${member.active ? '' : ', invited'})`);
      return `<tr><td>${escapeHtml(user.email)}</td><td>${labels.map(escapeHtml).join('<br>') || 'None'}</td><td>
<form method="post" action="/admin/users/password">${id}${passwordInput}<button>Reset password</button></form>
${joinable.length ? `<form method="post" action="/admin/users/organization">${id}<select name="organization" aria-label="Organization">${
    options(joinable.map((org) => [org.id, org.name]))}</select>${roleSelect()}<button>Add to organization</button></form>` : ''}
<form method="post" action="/admin/users/delete">${id}<button>Delete</button></form></td></tr>`;
    });
    const orgRows = orgs.map((org) => {
      const id = hidden('organization', org.id);
      const members = this.store.members(org.id).map((member) => {
        const memberId = hidden('member', member.id);
        return `<div>${escapeHtml(member.email)}${member.active ? '' : ' (invited)'}
<form method="post" action="/admin/members/role">${memberId}${roleSelect(member.role)}<button>Change role</button>
<button formaction="/admin/members/remove">Remove</button></form></div>`;
      });
      return `<tr><td><form method="post" action="/admin/organizations/rename">${id}<input name="name" required maxlength="500" aria-label="Name" value="${
        escapeHtml(org.name)}"><button>Rename</button></form>
<form method="post" action="/admin/organizations/delete">${id}<button>Delete</button></form></td><td>${members.join('') || 'Nobody yet'}</td></tr>`;
    });

    sendPage(response, status, `<h1>Administration</h1>
${notice ? `<p role="status">${escapeHtml(notice)}</p>` : ''}${alert(error)}
<h2>Users</h2>
<table><thead><tr><th>Email</th><th>Organizations</th><th>Actions</th></tr></thead>
<tbody>${rows.join('') || '<tr><td colspan="3">No users yet.</td></tr>'}</tbody></table>
<h3>Add a user</h3>
<form method="post" action="/admin/users/add">
<label>Email<input name="email" type="email" autocomplete="off" required></label>
<label>Password (at least ${MIN_PASSWORD_LENGTH} characters)${passwordInput}</label>
${orgs.length ? `<fieldset><legend>Organizations</legend>${orgs.map((org) =>
    `<label class="check"><input type="checkbox" name="organization" value="${escapeHtml(org.id)}">${escapeHtml(org.name)}</label>`).join('')}</fieldset>
<label>Role in these organizations${roleSelect()}</label>` : ''}
<button>Add user</button></form>
<h2>Organizations</h2>
<table><thead><tr><th>Name</th><th>Members</th></tr></thead>
<tbody>${orgRows.join('') || '<tr><td colspan="2">No organizations yet.</td></tr>'}</tbody></table>
<h3>Create an organization</h3>
<form method="post" action="/admin/organizations/add">
<label>Name<input name="name" required maxlength="500" autocomplete="off"></label>
<button>Create organization</button></form>`, "'self'", { wide: true });
  }
}
