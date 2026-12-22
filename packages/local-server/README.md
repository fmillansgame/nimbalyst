# Nimbalyst local server (prototype)

A small sync server for a team on a private network. It replaces `wss://sync.nimbalyst.com` for sign-in, teams and shared Markdown pages. Data stays in one SQLite file on the computer that runs it.

## Start

Requires Node.js 24 or later. From the repository root, after `pnpm install`:

```
pnpm --filter @nimbalyst/local-server start
```

It prints its address and the address of the **admin page**, where you create the accounts.

By default only the same computer can connect. To let the team in over the local network:

```
pnpm --filter @nimbalyst/local-server start --host 0.0.0.0
```

| Option | Default | Purpose |
| --- | --- | --- |
| `--host` | `127.0.0.1` | Address to listen on |
| `--port` | `8787` | Port |
| `--data` | `.nimbalyst-server` in your home folder | Where the data is stored |
| `--admin-password` | `admin` | Password of the admin page |

## Manage users

Open `/admin` on the server's address, for example `http://192.168.1.20:8787/admin`, and sign in with the admin password. From there you can add a user, set a new password, add someone to an organization with a role, and delete an account. A password left empty is generated and shown once.

People cannot create their own account. The email address is only a login: it does not have to exist, so `paul@team.local` works.

## Connect the app

1. In Settings > Accounts > **Sync server**, choose Custom and enter the printed address, for example `http://192.168.1.20:8787`. Everyone in the team must use the same address.
2. Use the browser sign-in button, labelled "Continue with Google". It opens this server's own sign-in page, not Google. Sign in there with the email and password you were given.
3. One person creates the organization in the app. The others are then added to it from the admin page, or invited from the app by email address. No email is sent: the invitation appears in their app. If it does not, restart the app.

Teammates' project folders are matched to the team by their git `origin` address.

## Look after it

- **Back up**: stop the server, then copy the data folder.
- **Forgotten password**: set a new one on the admin page, or `pnpm --filter @nimbalyst/local-server start reset-password person@example.com` prints a new one.

## Limits

- Use it on a private network only. There is no built-in HTTPS, so on plain `http://` passwords and pages can be read by anyone able to watch the network. Put an HTTPS reverse proxy in front if that matters.
- Data is not encrypted on disk.
- The admin page is open to everyone who can reach the server, and its default password is `admin`. Choose another with `--admin-password` unless you trust the whole network.
- Resetting a password ends the account's sessions, but an app that is already connected can stay connected until it reconnects.
- Not supported: mobile and personal session sync, trackers, attachments, page history on the server, comments inbox, messaging, share links, guests and per-project permissions.
