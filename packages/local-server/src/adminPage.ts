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
const options = (entries: Array<[value: string, label: string]>): string =>
  entries.map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`).join('');
const roleSelect = `<select name="role" aria-label="Role">${options(['member', ...ROLES.filter((role) => role !== 'member')]
  .map((role) => [role, role]))}</select>`;

/** Plain HTML forms with which the person running the server manages its accounts. */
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
          if (form.get('confirmed') !== 'yes') return this.sendDeleteConfirmation(response, user);
          this.teamApi.deleteUser(user);
          return this.sendUsers(response, 200, `${user.email} was deleted.`);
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
    const org = form.get('organization') ? this.requireOrg(form) : null;
    const { user, password } = await this.auth.createUser(form.get('email') ?? '', form.get('password') ?? '');
    if (org) this.teamApi.addMember(org.id, user.email, form.get('role'));
    return `${user.email} was added. Password: ${password}`;
  }

  private requireUser(form: URLSearchParams): UserRow {
    const user = this.store.userById(form.get('user') ?? '');
    if (!user) throw new HttpError(404, 'This account no longer exists');
    return user;
  }

  private requireOrg(form: URLSearchParams): OrgRow {
    const org = this.store.org(form.get('organization') ?? '');
    if (!org) throw new HttpError(404, 'Choose an organization');
    return org;
  }

  private sendSignIn(response: ServerResponse, status: number, error?: string): void {
    sendPage(response, status, `<h1>Administration</h1>${alert(error)}
<form method="post" action="/admin/login">
<label>Admin password<input name="password" type="password" autocomplete="current-password" required autofocus></label>
<button>Sign in</button></form>`, "'self'");
  }

  private sendDeleteConfirmation(response: ServerResponse, user: UserRow): void {
    const lost = this.teamApi.organizationsOnlyUsedBy(user);
    sendPage(response, 200, `<h1>Delete ${escapeHtml(user.email)}?</h1>
<p>This cannot be undone.</p>
${lost.length ? `<p role="alert">Nobody else is in these organizations. They will be deleted with all their pages: ${
    escapeHtml(lost.map((org) => org.name).join(', '))}</p>` : ''}
<form method="post" action="/admin/users/delete"><input type="hidden" name="user" value="${escapeHtml(user.id)}">
<input type="hidden" name="confirmed" value="yes"><button>Delete</button> <a href="/admin">Cancel</a></form>`, "'self'");
  }

  private sendUsers(response: ServerResponse, status: number, notice?: string, error?: string): void {
    const users = this.store.all<UserRow>('SELECT * FROM users ORDER BY email');
    const orgs = this.store.all<OrgRow>('SELECT * FROM orgs ORDER BY name');
    const orgOptions = options(orgs.map((org) => [org.id, org.name]));
    const orgNames = new Map(orgs.map((org) => [org.id, org.name]));
    const passwordInput = `<input name="password" autocomplete="off" minlength="${MIN_PASSWORD_LENGTH}" placeholder="Empty: generate one" aria-label="New password">`;

    const rows = users.map((user) => {
      const id = `<input type="hidden" name="user" value="${escapeHtml(user.id)}">`;
      const memberships = this.store.all<MemberRow>('SELECT * FROM members WHERE email = ? ORDER BY created_at', user.email)
        .map((member) => `${orgNames.get(member.org_id)} (${member.role}${member.active ? '' : ', invited'})`);
      return `<tr><td>${escapeHtml(user.email)}</td><td>${escapeHtml(memberships.join(', ')) || 'None'}</td><td>
<form method="post" action="/admin/users/password">${id}${passwordInput}<button>Reset password</button></form>
${orgs.length ? `<form method="post" action="/admin/users/organization">${id}<select name="organization" aria-label="Organization">${orgOptions}</select>${roleSelect}<button>Add to organization</button></form>` : ''}
<form method="post" action="/admin/users/delete">${id}<button>Delete</button></form></td></tr>`;
    });

    sendPage(response, status, `<h1>Users</h1>
${notice ? `<p role="status">${escapeHtml(notice)}</p>` : ''}${alert(error)}
<table><thead><tr><th>Email</th><th>Organizations</th><th>Actions</th></tr></thead>
<tbody>${rows.join('') || '<tr><td colspan="3">No users yet.</td></tr>'}</tbody></table>
<h2>Add a user</h2>
<form method="post" action="/admin/users/add">
<label>Email<input name="email" type="email" autocomplete="off" required></label>
<label>Password (at least ${MIN_PASSWORD_LENGTH} characters)${passwordInput}</label>
${orgs.length ? `<label>Organization<select name="organization"><option value="">None</option>${orgOptions}</select></label>
<label>Role${roleSelect}</label>` : '<p>There is no organization yet. Create one from the app, then add people to it here.</p>'}
<button>Add user</button></form>`, "'self'", { wide: true });
  }
}
