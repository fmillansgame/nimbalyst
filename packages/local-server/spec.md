# Nimbalyst sync server: specification

This document lets someone who has never seen the Nimbalyst source code build a server that the Nimbalyst desktop app can use for sign-in, organizations and shared pages edited together in real time. The server may be a new program or part of an existing internal tool, in any language.

Hand over these three files together:

| File | Content |
| --- | --- |
| `spec.md` | This document: what the server does and the rules it follows |
| [`spec/protocol.ts`](./spec/protocol.ts) | The exact shape of every message and JSON body, as TypeScript types |
| [`spec/conformance.mjs`](./spec/conformance.mjs) | A script that signs in to a running server and checks it against this document |

**MUST** marks what the app needs in order to work, or what protects people's pages. **SHOULD** marks good behavior the app does not depend on. Everything under "Free choices" is up to you. When this document and `protocol.ts` disagree about a field, `protocol.ts` wins.

## 1. Overview

The desktop app has a setting, Settings > Accounts > Sync server > Custom, that takes the address of the server. The app then uses three things on that address:

1. **Sign-in in the browser.** The app opens a page of the server in the person's browser. The server recognizes the person in any way it likes and hands a session to the app.
2. **An HTTP API with JSON bodies** for organizations, members, invitations and projects.
3. **WebSockets with JSON messages.** One per organization for the list of pages and members, and one per open page for its content.

### Vocabulary

| Word | Meaning |
| --- | --- |
| User | An account, identified by an email address. It has a **user id** |
| Personal organization | A private organization id that every user has, with no members, no pages and no name. It only exists because tokens are always issued for some organization |
| Organization | A group of people sharing pages, for example a department. One user can be in several. The HTTP API calls it a "team" |
| Member | A user inside one organization. It has a **member id**, different from the user id and different in each organization |
| Project | A code repository attached to an organization. It has a `projectId` and a separate `teamProjectId`. The app uses it to find which organization the open folder belongs to |
| Page | A shared document. The protocol calls it a "document" |
| Session token | Opaque, long-lived secret that proves a sign-in |
| Token, or JWT | Short-lived proof for one organization. A **personal token** is for the personal organization, an **organization token** for a real one |

### Names that no longer mean what they say

An older version of the protocol encrypted content in the app. That is gone, but the field names stayed. `encryptedTitle` holds the title in clear, `encryptedUpdate` and `encryptedState` hold plain bytes in base64, and `iv` and `titleIv` are always the empty string. The server MUST send the empty string in these fields: the app treats any other value as unreadable content. "Folder" in `parentFolderId` means the parent page.

### Free choices

- Language, framework, database, and how data is stored.
- How users are created and recognized: own passwords, the internal tool's accounts, single sign-on.
- How organizations are created and who is put in them, for example from the tool's departments. The app can also create organizations and invite people through the HTTP API; see [section 5](#5-http-api).
- Everything about an administration interface. The app never uses one; see [section 9](#9-administration).

## 2. Where the server listens

- The server MUST be alone at the root of an origin, such as `https://sync.example.com` or `http://192.168.1.20:8787`. The app refuses an address with a path, so `https://tool.example.com/nimbalyst` is impossible. To add this to an existing tool, give it its own host name or port.
- HTTP and WebSocket share that origin: `https` goes with `wss`, `http` with `ws`.
- The app accepts plain `http://` only when the host is `localhost`, a name ending in `.local`, or a private address (`127.x`, `10.x`, `172.16-31.x`, `192.168.x`, `169.254.x`, IPv6 loopback, unique local or link-local). Any other host needs `https://`, internal names such as `http://tool.lan` included.
- `GET /health` MUST answer 2xx without authentication and without a redirect. The app's "Test connection" button calls it. Suggested body: `{"status":"ok"}`.
- Calls come from the app's main process, not from a web page, so CORS headers are not needed.
- Behind a reverse proxy, allow WebSocket upgrades on `/sync/` and an idle time longer than the ping interval ([section 6.1](#61-connecting)). Tokens travel in the query string there, so keep that query string out of access logs.

## 3. Identity, sessions and tokens

### Ids

Ids are strings chosen by the server, stable for life and never reused. An organization id MUST NOT contain `:` or `/`, because it appears in `org:{orgId}:doc:{documentId}`. Random UUIDs with a prefix (`organization-…`, `member-…`) work well.

Users and members are matched by email address. Compare addresses in lower case, without surrounding spaces. The address is only a name for the account and does not have to receive mail.

### Session token

- An unguessable random string, at least 256 bits. Store only a hash of it.
- Its lifetime SHOULD be long, since the person signs in again in the browser when it ends. 30 days, extended at each use, works well.
- Several sessions per user are normal: one per computer.
- Keeping the same token on refresh is simplest and safest. If you replace it, the app stores the new one from the response, but two calls can be in flight with the old one, so the old one MUST keep working for a while.
- Changing a password or disabling an account MUST end the user's sessions.

### Token (JWT)

Three base64url parts separated by dots. The app does not verify the signature but it decodes the payload, so the format is not optional. It MUST carry these claims:

```json
{
  "sub": "member-3f0c…",
  "organization_id": "organization-91aa…",
  "https://stytch.com/organization": { "organization_id": "organization-91aa…" },
  "iat": 1798000000,
  "exp": 1798000300
}
```

- `sub` is the **user id** in a personal token and the **member id** in an organization token.
- The organization id is there twice because different parts of the app read different claims. Both MUST be the same.
- `exp` is in seconds. The app renews a token 60 seconds before it ends, so the lifetime MUST be clearly longer than that. Five minutes is a good value.
- Add any claim you need, for example the user id in organization tokens.
- Sign with a key kept on the server (HS256 is enough) that survives restarts. When verifying, check the signature with the one algorithm you use, whatever the token's header says, then `exp`, then that the user still exists.

A token only says who someone was when it was issued. Membership and role MUST be read from the database for every HTTP call and every WebSocket message, so that removing or demoting someone applies immediately.

## 4. Sign-in

### 4.1 From the browser to the app

The app listens on a random local port and opens this address in the browser. The path says "google" for historical reasons only; the button in the app is labelled "Continue with Google".

```
GET /auth/login/google?client_redirect=http%3A%2F%2F127.0.0.1%3A50123%2Fauth%2Fcallback&state=NONCE
```

1. The server checks `client_redirect` and `state`, as described below.
2. The server recognizes the person. This part is free: a sign-in form, the internal tool's existing session, or a trip through single sign-on. Keep `client_redirect` and `state` along the way and check them again at the end.
3. The server answers with an HTML page that immediately submits a form to the app, with the fields of `SignedIn` in the body:

```html
<form method="post" action="http://127.0.0.1:50123/auth/callback?state=NONCE">
  <input type="hidden" name="session_token" value="…">
  <input type="hidden" name="session_jwt" value="…">
  <input type="hidden" name="user_id" value="…">
  <input type="hidden" name="org_id" value="…">
  <input type="hidden" name="email" value="…">
  <input type="hidden" name="expires_at" value="2027-01-21T10:00:00.000Z">
  <button>Return to Nimbalyst</button>
</form>
<script>document.forms[0].submit()</script>
```

- `session_jwt` MUST be a personal token, `user_id` its `sub` and `org_id` the personal organization id.
- `state` MUST be in the query string of the action, unchanged. The other fields MUST be in the body, never in an address, so that no secret ends up in the browser history.
- The body must stay under 64 KB. Send it once: the app closes the port after the first valid request, or after 15 minutes.
- To report a failure to the app instead, submit the same form with `error` and `error_description`. Showing the error on the server's own page is just as good.

**The redirect check is the most important security rule here**, because a session goes to that address. `client_redirect` MUST be exactly `http://127.0.0.1:{port}/auth/callback`: scheme `http`, host `127.0.0.1` and not `localhost`, an explicit port, that path, no user name or password. `state` MUST be present. Otherwise answer 400 and send nothing. Parse the address with a real URL parser and rebuild the target from the port alone; comparing text prefixes would accept `http://127.0.0.1.evil.example`.

If you write your own sign-in form, also limit repeated failures per email and per remote address, answer an unknown email exactly like a wrong password, hash passwords with a slow function (scrypt, Argon2id), escape everything written into HTML, and send `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. If you send a Content-Security-Policy, its `form-action` must allow the app's `http://127.0.0.1:{port}`.

### 4.2 Refreshing

`POST /auth/refresh` with `{"session_token":"…"}` and no `Authorization` header.

- Valid: 200 with a `SignedIn` body, holding a fresh **personal** token.
- Unknown or ended: 401 with `{"expired":true,"error":"Session expired"}`.

Use 401 only when the session is really over: the app then asks the person to sign in again. On an internal failure, answer 5xx.

### 4.3 Sign-in by email link

The app also offers "magic link" sign-in: `POST /api/auth/magic-link` with `{"email","redirect_url"}` and no `Authorization` header, where `redirect_url` is the callback address with its `state`. A server that does not send email MUST answer 501 with an `error` text, which the app shows. A server that does answers `{"success":true}` and later finishes with step 3 above, applying the same check to `redirect_url`.

## 5. HTTP API

### 5.1 Common rules

- Every path below starts with `/api` and needs `Authorization: Bearer {token}`. A missing, invalid or expired token MUST give 401: the app then refreshes and tries once more. Do not use 401 for anything else.
- Every response MUST be JSON, including after a deletion: the app parses the body of every successful response, so an empty 204 is an error for it.
- Every failure has a body `{"error":"…"}`. The app shows this text to people, so write a sentence they can act on.
- The app gives up after 15 seconds.
- Ignore unknown fields in a request. Answer an unknown path with 501 or 404 and an `error`. The app calls several things this document leaves out ([section 10](#10-left-out)) and copes with the refusal.
- Trim text fields, and refuse with 400 those that are empty or longer than 500 characters.

| Status | Meaning |
| --- | --- |
| 400 | Something in the request is not valid |
| 401 | The token or the session is not valid |
| 403 | Known person, but not a member, or the role does not allow it |
| 404 | The member, or the thing, does not exist |
| 409 | Conflicts with the current state, for example removing the last admin |
| 501 | This server does not do that |

### 5.2 Roles

| Role | Read pages | Write pages | Manage people, projects, settings |
| --- | --- | --- | --- |
| `owner`, `admin` | yes | yes | yes |
| `member` | yes | yes | no |
| `viewer` | yes | no | no |

`owner` and `admin` have the same rights. The app can also offer `guest`, a person limited to chosen projects. This server has no per-project rights, so it MUST refuse `guest` with 400 rather than give a guest access to everything.

An organization MUST keep at least one active `owner` or `admin` through this API: refuse with 409 any change of role, removal or account deletion that would leave none.

### 5.3 With a personal token

**`GET /api/teams`** lists the organizations the person belongs to or is invited to, as `{"teams":[Team]}`.

- An invitation has `membershipType` `"invited_member"`, and `teamMemberId` and `owningPersonalOrgId` null.
- A membership has `"active_member"`, the member id, and as `owningPersonalOrgId` the caller's own personal organization id. The app refuses to attach the organization to the account when that value is not the one it signed in with.
- `projects` is an empty list when the organization has none.

**`POST /api/teams`** with `CreateTeamRequest` creates an organization. The caller becomes its first member, with role `admin`, and its first project is created with the `gitRemoteHash` and `remoteUrl` given, if any. Answers `CreateTeamResponse`. Right after, the app calls `switch` then `set-key-custody-mode`, and reports the creation as failed if either fails.

**`POST /api/teams/{orgId}/switch`** with `{"sessionToken"}` exchanges the session for a token of that organization.

1. Check that the session token is valid and belongs to the same user as the bearer token, otherwise 401.
2. If `orgId` is the user's personal organization, answer `{"sessionJwt","sessionToken"}` with a new personal token. The app uses this to renew it.
3. Otherwise find the member with the user's email in that organization. None: 403.
4. If the person was only invited, this call **accepts the invitation**: make the member active and send `memberAdded` to the organization.
5. Answer the full `SwitchResponse`, with `"bindingRecorded":true`.

This is the only call on `/api/teams/{orgId}/…` that accepts a token of another organization, so check the bearer token but not its organization.

**`POST /api/account/delete`** deletes the caller's account. Remove the user from all organizations; an organization left with nobody goes away with its pages. Refuse with 409 when the user is the only admin of an organization with other active people. Close the person's sockets with 4002. Answers `{"deleted":true}`. A server whose accounts are managed elsewhere may answer 403 with an explanation.

### 5.4 With an organization token

The token MUST be for the `{orgId}` in the path and its member MUST exist and be active, otherwise 403. A personal token is refused here. "Admin" means role `owner` or `admin`, otherwise 403.

| Call | Who | What it does |
| --- | --- | --- |
| `PUT /api/teams/{orgId}` `{"name"}` | admin | Rename. Answers `{"orgId","name"}` |
| `DELETE /api/teams/{orgId}` | admin | Delete the organization with its members, projects and pages, and close its sockets with 4002. Accounts stay. Answers `{"deleted":true}` |
| `GET …/members` | anyone | `MembersResponse`, invited people included |
| `POST …/invite` `InviteRequest` | admin | Add an invitation. 409 when the person is already in or invited. The address need not have an account yet. No mail is needed: the app shows the invitation once the person signs in. Answers `InviteResponse` |
| `PUT …/members/{memberId}` `{"role"}` | admin | Change a role and send `memberRoleChanged`. Answers `{"success":true}` |
| `DELETE …/members/{memberId}` | admin, or oneself | Remove a member or an invitation, close that member's sockets with 4002 and send `memberRemoved`. Answers `{"success":true}` |
| `GET …/projects` | anyone | `{"projects":[Project]}`, primary first |
| `POST …/projects` `AddProjectRequest` | admin | Add a project. The first one of an organization becomes the primary project. Answers `AddProjectResponse` |
| `PUT …/project-identity` `{"gitRemoteHash"}` | admin | Set the hash of the primary project. Answers `{"success":true}` |
| `DELETE …/project-identity` | admin | Clear that hash. Answers `{"success":true}` |
| `GET …/project-access?projectId=…` | admin | Every active member with the project role that follows from their role: admins `project-admin`, `member` `project-editor`, `viewer` `project-viewer` |
| `GET …/settings` | anyone | `{"settings":OrgSettings}` |
| `PUT …/settings` `OrgSettings` | admin | Replace the settings and send `orgSettingsUpdated`. Answers `{"settings":…}` |
| `GET …/conversations` | anyone | `{"conversations":[]}` |
| `GET …/key-status` | anyone | `KeyStatusResponse` |
| `POST …/set-key-custody-mode` `{"mode":"server-managed"}` | admin | Nothing to do. Answers `{"mode":"server-managed"}`, and 400 for any other mode |

**Settings.** Until someone saves settings, answer `{"version":1,"messaging":{"roomsEnabled":false,"dmsEnabled":false,"roomCreation":"admins"}}`. Do not leave them out: the app takes a missing value as "enabled" and shows a messaging feature this server does not have.

**Invitation grants.** `projectGrants` asks for a role on one project. Every member already reaches every project with the role given by the table above, so a grant for exactly that role counts as applied, and any other goes into `projectGrantsFailed`. The invitation itself succeeds.

### 5.5 How a folder finds its organization

The app computes `gitRemoteHash` from the `origin` address of the open folder's git repository and looks for it in the `projects` of `GET /api/teams`. The server only stores the text and gives it back; it never computes it. An administration page that wants to prepare the link can do so like this:

1. Take the output of `git remote get-url origin`.
2. For an address with a scheme (`https://`, `ssh://`), keep host, port if it is not the default one, and path. For `git@host:group/repo.git`, drop everything up to `@` and replace the first `:` with `/`.
3. Remove trailing slashes, then one trailing `.git`, then trailing slashes again. Put in lower case.
4. SHA-256 of the result, in lower-case hexadecimal.

`https://user@git.example.com/Group/Repo.git` and `git@git.example.com:group/repo.git` both give `git.example.com/group/repo`.

A repository should be linked to one organization only, since the app picks a single match.

## 6. WebSockets

### 6.1 Connecting

```
GET /sync/org:{orgId}:team?token={token}&platform=desktop&version=1.2.3
GET /sync/org:{orgId}:doc:{documentId}?token={token}&platform=desktop&version=1.2.3
```

`{documentId}` is percent-encoded. Decode it once, after splitting the path: a real id can contain `:`, `/`, spaces or `%`. Ids are chosen by the app, unique only within an organization, and opaque to the server. `platform` and `version` are for information.

Decide before accepting the upgrade, and refuse with a plain HTTP status:

| Status | When |
| --- | --- |
| 401 | The token is missing, invalid or expired |
| 403 | The token is for another organization, or the member is not active |
| 404 | The page is not registered in this organization |
| 501 | Any other kind of room |

The status matters: after 401 or 403 the app fetches a new token before trying again, and after repeated 404 it slows down to one attempt every five minutes. A refused or lost connection is retried with a growing delay, up to about 30 seconds.

Once connected:

- Each message is one JSON object in a text frame, with a `type`.
- **The app speaks first.** Send nothing on connection.
- Handle the messages of one connection in the order received, and answer in that order. The app relies on it.
- Accept frames of at least 32 MB: a page with embedded images travels as one message.
- Send a WebSocket ping about every 30 seconds and drop a connection that did not answer the previous one. The app does not ping.
- A token that expires while the socket is open does not close it. For each message, check that the member still exists and is active, and use the current role.

| Close code | When | What the app does |
| --- | --- | --- |
| 4002 | The person was removed, or the organization or account was deleted | May try again, and must then be refused with 403 |
| 4003 | The page was deleted for good | May try again, and must then be refused with 404 |
| 1008 | The frame is not JSON or has no `type` | Reconnects |
| 1011 | Internal error, for example a failed write | Reconnects and sends again what was not acknowledged |

On an internal error, close the socket. Never answer as if a write succeeded, and never drop it silently.

### 6.2 "Everyone" and "the others"

In the next two sections, a message goes either to its **author** (the connection that caused it), to **everyone** on that socket type in that organization (or on that page), or to **the others** (everyone except the author's connection). The distinction is by connection, not by person: someone signed in on two computers must receive on one what they typed on the other. Send only after the change is committed.

## 7. Team socket: members and the list of pages

After opening, the app sends `teamSync`. When it gets the answer it sends `docIndexSync`, `folderIndexSync` and `feedbackIndexSync`.

| Message | Answer to the author |
| --- | --- |
| `teamSync` | `teamSyncResponse` with the whole `TeamState` |
| `docIndexSync` | `docIndexSyncResponse` with every page, those in Trash included |
| `folderIndexSync` | `folderIndexSyncResponse` with `"folders":[]` |
| `feedbackIndexSync` | `feedbackIndexSyncResponse` with `"entries":[]` |

Viewers may send these four. Every other message changes something: from a viewer, refuse it with the error code `forbidden`.

### Capability flags

`TeamState` MUST contain `"pageTree":true`, `"authorWriteEcho":true` and `"authorTitleEcho":true`. They promise that pages are nested under pages, that the author of a move, removal or rename receives the resulting broadcast too, and that refusals carry `requestId`. The app waits for that echo to confirm the change, so the promise must be kept. Leave out other flags, such as `pageFields`, unless you implement what they announce.

### Changing the list

| Message | Effect | Sent when committed |
| --- | --- | --- |
| `docIndexRegister` | Create the page or, when the id exists, update it. The app sends it again when unsure, so this must be safe to repeat | `docIndexRegistered` to the author, then `docIndexBroadcast` to the others |
| `docIndexUpdate` | Rename. Sets `updatedAt` and `lastWriterUserId` | `docIndexBroadcast` to everyone |
| `docMove` | Change the parent and the position | `docIndexBroadcast` to everyone |
| `docTrash` | Set `trashedAt` to the time given. The page keeps its parent and its content | `docIndexBroadcast` to everyone |
| `docRestore` | Set `trashedAt` to null | `docIndexBroadcast` to everyone |
| `docIndexRemove` without `purge` | Exactly `docTrash`, with the current time | `docIndexBroadcast` to everyone |
| `docIndexRemove` with `"purge":true` | Delete the page and its content for good | see below |

`docIndexBroadcast` always carries the complete `PageEntry`, as it is after the change.

**Registering.** The page MUST exist when `docIndexRegistered` is sent, because the app opens its page socket next. Without a `projectId`, use the `teamProjectId` of the primary project. A page created this way has `hasContent` false. Registering an existing page keeps `createdBy`, `createdAt`, `trashedAt`, `hasContent` and the project; it keeps `sortOrder` too when the message has none.

**Parents.** A parent is another page of the organization (`parentKind` `"page"`), or a tracker item this server does not know (`"item"`), whose id is stored without a check. When the parent changes to a page, check that it exists and is not in Trash (`folder_not_found`), and that it is not the page itself or one of its descendants (`folder_cycle`). Trashing a page leaves its children as they are.

**Position.** `sortOrder` is any number, including fractions, or null. The app sorts; the server only stores it.

**Deleting for good.** Only a page already in Trash can be purged, otherwise answer `not_in_trash`. Its direct children move up to its own parent. Then send a `docIndexBroadcast` for each child, a `docIndexRemoveBroadcast` to everyone, and close the page's sockets with 4003. Purging a page that no longer exists just sends `docIndexRemoveBroadcast`. Never delete content for any other message: this is what makes a mistaken removal recoverable.

### Refusals

```json
{ "type": "error", "code": "folder_cycle", "message": "A page cannot move under itself", "requestId": "move-1" }
```

Copy `requestId` from the refused message when it has one: without it, the app waits and cannot undo what it already shows. Change nothing when refusing, and keep the socket open.

| Code | When |
| --- | --- |
| `forbidden` | The role is read-only |
| `document_not_found` | The page to change does not exist |
| `folder_not_found`, `folder_cycle`, `not_in_trash` | See above |
| `encrypted_title` | `titleIv` is not empty |
| `invalid_message` | A required field is missing or has the wrong type |
| `unsupported` | Unknown message type. The app sends some for features left out here |

### Changes that come from elsewhere

Whatever causes them (the HTTP API, an administration page, the internal tool), send these to every team socket of the organization:

| Event | Message |
| --- | --- |
| Someone became an active member | `memberAdded` |
| Someone left, was removed, or lost their account | `memberRemoved` |
| A role changed | `memberRoleChanged` |
| Settings changed | `orgSettingsUpdated` |
| A page's content changed | `docIndexBroadcast` with the new `updatedAt`, `lastWriterUserId` and `hasContent`. Limit it to about one every two seconds per page, and always send a last one after the final edit |

An invitation sends nothing until it is accepted.

## 8. Page socket: editing together

### 8.1 What the server stores

The content of a page is a [Yjs](https://docs.yjs.dev/) document. Yjs is a CRDT: people edit their own copy, exchange small binary *updates*, and all copies end up identical whatever the order of arrival, even if an update is applied twice. The server never needs to understand the text. For each page it keeps:

- **An ordered list of updates.** Each has a `sequence`: 1, 2, 3… without gaps, assigned by the server in a transaction. A sequence is never reused, not even after compaction.
- **At most one snapshot**: one Yjs update that replaces every update up to and including `replacesUpTo`.
- **The head**: the highest sequence ever assigned. It survives compaction.

Bytes are in the Yjs **v1** update encoding, in standard base64 with padding. Reading and merging them needs a Yjs implementation: `yjs` in JavaScript, `yrs` in Rust, or a binding of `yrs` for other languages. Its exact version does not matter.

### 8.2 Reading: `docSyncRequest`

The app sends `{"type":"docSyncRequest","sinceSeq":N}`, where N is the last sequence it has, 0 at first. Answer the author with `docSyncResponse`:

1. If there is a snapshot and `N < replacesUpTo`, include it and start after `replacesUpTo`. Otherwise leave `snapshot` out and start after N.
2. Add the following updates in order, up to a limit, for example 200 updates or 4 MB, but always at least one if there is any.
3. `cursor` is the sequence of the last update included, or where you started if there is none. `hasMore` is true when `cursor` is lower than the head. The app then asks again with `sinceSeq` equal to `cursor`.

Always fill in, in every answer:

- `serverHead`: the head, 0 for a new page.
- `serverHasState`: true once the page has received an update, compacted or not. **Get this right.** On false, the app considers the page new and sends its own first content, so a wrong false duplicates the text of the page.
- `canWrite` and `canComment`: both true, except for a viewer.
- `lastWriterUserId` and `lastUpdatedAt`: from the page, or null while the head is 0.

Subscribe the connection to broadcasts as soon as it opens. An update can then arrive both as a broadcast and in an answer, which is harmless. An update that arrives in neither is lost to that person until they reconnect.

### 8.3 Writing: `docUpdate`

1. Viewer: answer the error `document_read_only`. The app then marks the page read-only.
2. Decode the base64 and check that a Yjs implementation can read the bytes. Otherwise, or when `iv` is not empty, answer `document_update_invalid` and store nothing. One unreadable update in the list would break the page for everyone.
3. In one transaction, assign the next sequence, store the bytes with the member id and the time, and update the page: head, `hasContent` true, `lastWriterUserId`, `updatedAt`.
4. Send `docUpdateAck` to the author with its `clientUpdateId`, if it sent one.
5. Send `docUpdateBroadcast` to the others on this page.
6. Announce the change on the team socket, as described in section 7.

Errors look like `{"type":"error","code":"document_read_only","message":"…","clientUpdateId":"u2"}` and the socket stays open. `clientUpdateId` is what lets the app match the error to its pending write.

The acknowledgement is a promise that the update is on disk: the app deletes its own copy. Without one within 10 seconds, the app reconnects and sends the same bytes again, possibly with the same `clientUpdateId`. Storing them twice is harmless.

### 8.4 Compaction: `docCompact`

From time to time one of the connected apps offers its whole document to replace the updates up to `replacesUpTo`. Always answer the author with `docCompactAck`, copying `clientCompactId`.

- Refuse, with `accepted` false and an `error`, from a viewer (`document_read_only`), and (`compaction_invalid`) when the bytes are not readable, when `replacesUpTo` is not an integer from 1 to the head, or when it is not higher than that of the current snapshot.
- Otherwise build the new snapshot by **merging three things: the current snapshot, every stored update up to `replacesUpTo`, and the state received**. Never store the received state alone: an app that missed an update would erase it for everyone. Then, in one transaction, replace the snapshot and delete the updates it covers. Updates with a higher sequence stay. The head does not change.

Merging means applying all of them to an empty Yjs document and encoding its state, or using `mergeUpdates`.

A first version may refuse every compaction. Nothing breaks; pages only get slower to open as their history grows.

### 8.5 Cursors: `docAwareness`

Send `docAwarenessBroadcast` to the others on this page, with `encryptedState` and `iv` copied from the message and `fromUserId` set to the author's member id. Do not store it and do not look inside. Viewers may send it. It can arrive twice a second per person.

Ignore other message types on this socket, for example `docSetMetadata` or `docDecisionCommand`.

## 9. Administration

The app needs none of this, but someone must be able to create accounts, since people cannot do it themselves. If the internal tool does not already cover it, provide a way to:

- Add a user with an email and a password, chosen or generated and shown once. Set a new password. Delete a user after a confirmation.
- Create, rename and delete organizations. State how many pages a deletion destroys and ask for a confirmation.
- Put a user in several organizations with a role in each, change that role, and remove the user from one. Adding someone who has a pending invitation accepts it.

Compared with the HTTP API, an administrator can always repair things, so two rules differ: an organization may be left without an admin or without anyone, and deleting a user keeps the organizations and their pages. An organization created here has no project until an admin links a folder in the app.

Changes made here MUST have the same effects on open sockets as those made through the API: the messages of section 7, and the close codes of section 6.1.

When the internal tool already has people and departments, the simplest mapping is one Nimbalyst organization per department and one member per person in it. Keep the generated ids in a table of your own rather than deriving them from names, which change.

## 10. Left out

The app has other features that call this server. All of them degrade cleanly when refused with 501, or with the error `unsupported` on a socket. This document does not specify them:

- Personal and mobile sync: rooms `org:{orgId}:user:{userId}:…`, and `/api/devices`, `/api/sessions`.
- Trackers: rooms `org:{orgId}:tracker:{teamProjectId}`, and the messages `typePlacement…` and `itemPlacement…`.
- Images and attachments in shared pages: `/api/collab/docs/{documentId}/assets`.
- Page history on the server: `/sync/{room}/revisions`.
- Messaging, inbox and feedback requests: rooms `…:conversation:…`, `…:inbox`, `…:feedbackRequest:…`.
- Public share links: `/share`, `/shares`.
- Guests and rights per project: `POST` and `DELETE …/project-access`.
- Moving projects and merging organizations: `…/move-project`, `…/merge-into`.
- Search across pages, page links, marks and fields: `pageSearchQuery`, `pageLinksQuery`, `pageMarksQuery`, `docIndexSetFields`.

## 11. Suggested data model

One possible layout. Any store works if it has transactions and unique constraints.

| Table | Columns |
| --- | --- |
| `users` | `id`, `email` (unique), `password_hash` or a reference to the tool's account, `personal_org_id` (unique), `created_at` |
| `sessions` | `token_hash`, `user_id`, `expires_at` |
| `orgs` | `id`, `name`, `created_by`, `created_at`, `settings` (JSON, null until saved) |
| `members` | `id`, `org_id`, `email`, `role`, `active` (false = invited), `created_at`; unique (`org_id`, `email`) |
| `projects` | `id`, `org_id`, `team_project_id` (unique), `name`, `git_remote_hash`, `remote_url`, `is_primary`, `created_at` |
| `documents` | `org_id`, `id`, `project_id` (holds a `teamProjectId`), `title`, `document_type`, `metadata_version`, `file_extension`, `editor_id`, `parent_id`, `parent_kind`, `sort_order`, `trashed_at`, `has_content`, `created_by`, `last_writer`, `created_at`, `updated_at`, `head_seq`; key (`org_id`, `id`) |
| `doc_updates` | `org_id`, `document_id`, `sequence`, `data`, `sender_id`, `created_at`; key (`org_id`, `document_id`, `sequence`) |
| `doc_snapshots` | `org_id`, `document_id`, `data`, `replaces_up_to`, `created_at`; key (`org_id`, `document_id`) |

Members refer to users by email, so an address can be invited before its account exists.

Broadcasts reach only the connections of the process that sends them. Run a single process, or connect several with a shared channel such as Redis or PostgreSQL `LISTEN`.

## 12. Example of a session

Alice (A) and Bob (B) are in the same organization. `->` is sent to the server, `<-` by the server.

```
A: GET /sync/org:organization-1:team?token=…
A -> {"type":"teamSync"}
A <- {"type":"teamSyncResponse","team":{"metadata":{"orgId":"organization-1","name":"R&D","gitRemoteHash":null,"teamProjectId":"tracker-1","createdBy":"member-a","createdAt":1798000000000},"members":[{"userId":"member-a","role":"admin","email":"alice@team.local"},{"userId":"member-b","role":"member","email":"bob@team.local"}],"documents":[],"folders":[],"pageTree":true,"authorWriteEcho":true,"authorTitleEcho":true,"settings":{"version":1,"messaging":{"roomsEnabled":false,"dmsEnabled":false,"roomCreation":"admins"}}}}

A -> {"type":"docIndexRegister","documentId":"9b2e","encryptedTitle":"Notes","titleIv":"","documentType":"markdown","projectId":null,"parentFolderId":null}
A <- {"type":"docIndexRegistered","documentId":"9b2e"}
B <- {"type":"docIndexBroadcast","document":{"documentId":"9b2e","encryptedTitle":"Notes","titleIv":"","documentType":"markdown","createdBy":"member-a","createdAt":1798000001000,"updatedAt":1798000001000,"projectId":"tracker-1","lastWriterUserId":"member-a","parentFolderId":null,"parentKind":"page","sortOrder":null,"trashedAt":null,"hasContent":false}}

A and B: GET /sync/org:organization-1:doc:9b2e?token=…
A -> {"type":"docSyncRequest","sinceSeq":0}
A <- {"type":"docSyncResponse","updates":[],"hasMore":false,"cursor":0,"serverHead":0,"serverHasState":false,"lastWriterUserId":null,"lastUpdatedAt":null,"canWrite":true,"canComment":true}
A -> {"type":"docUpdate","encryptedUpdate":"AQHu…","iv":"","clientUpdateId":"u1"}
A <- {"type":"docUpdateAck","clientUpdateId":"u1","sequence":1}
B <- {"type":"docUpdateBroadcast","encryptedUpdate":"AQHu…","iv":"","senderId":"member-a","sequence":1}
```

## 13. Checking a server

Install the only dependency next to the script with `npm install yjs`, start the server with two test accounts that are in no organization in common, then run:

```
node conformance.mjs http://192.168.1.20:8787
```

The script needs Node.js 22 or later. It plays the role of the app: it prints two addresses to open in a browser, one per account, so it works with any way of signing in. Use a private window for the second one if the server remembers the first person. It then creates an organization, runs its checks in it, and deletes it. Each line says `ok` or `FAIL`, and the exit code is 1 when something failed.

It does not cover everything. Also check by hand:

- With the real app: sign in, create an organization, link a folder, share a page, and edit it from two computers.
- Sessions, tokens and pages survive a restart of the server.
- A page with several large images opens and can be edited.
- Killing the server while someone types loses nothing once it is back.

A reference implementation in TypeScript is in the `src` folder next to this document. It follows this specification and is about 1,800 lines long.
