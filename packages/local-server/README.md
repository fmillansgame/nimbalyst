# Nimbalyst local server (prototype)

A small sync server for a team on a private network. It replaces `wss://sync.nimbalyst.com` for sign-in, teams and shared Markdown pages. Data stays in one SQLite file on the computer that runs it.

## Start

Requires Node.js 24 or later. From the repository root, after `pnpm install`:

```
pnpm --filter @nimbalyst/local-server start
```

It prints its address and a **signup code**. Anyone creating an account needs that code, so give it only to your team.

By default only the same computer can connect. To let the team in over the local network:

```
pnpm --filter @nimbalyst/local-server start --host 0.0.0.0
```

| Option | Default | Purpose |
| --- | --- | --- |
| `--host` | `127.0.0.1` | Address to listen on |
| `--port` | `8787` | Port |
| `--data` | `.nimbalyst-server` in your home folder | Where the data is stored |

## Connect the app

1. In Settings > Accounts > **Sync server**, choose Custom and enter the printed address, for example `http://192.168.1.20:8787`. Everyone in the team must use the same address.
2. Use the browser sign-in button, labelled "Continue with Google". It opens this server's own sign-in page, not Google. Create an account there with the signup code.
3. One person creates the organization and invites the others by email address. No email is sent: the invitation appears in their app. If it does not, restart the app.

Teammates' project folders are matched to the team by their git `origin` address.

## Look after it

- **Back up**: stop the server, then copy the data folder.
- **Forgotten password**: `pnpm --filter @nimbalyst/local-server start reset-password person@example.com` prints a new one.

## Limits

- Use it on a private network only. There is no built-in HTTPS, so on plain `http://` passwords and pages can be read by anyone able to watch the network. Put an HTTPS reverse proxy in front if that matters.
- Data is not encrypted on disk.
- Email addresses are not verified: anyone with the signup code can register any address that has no account yet, including one that has been invited.
- Not supported: mobile and personal session sync, trackers, attachments, page history on the server, comments inbox, messaging, share links, guests and per-project permissions.
