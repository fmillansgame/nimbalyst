import { homedir, networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Auth, DEFAULT_ADMIN_PASSWORD } from './auth.ts';
import { startLocalServer } from './server.ts';
import { Store } from './store.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8787' },
    data: { type: 'string', default: join(homedir(), '.nimbalyst-server') },
    'admin-password': { type: 'string', default: DEFAULT_ADMIN_PASSWORD },
  },
});
const adminPassword = values['admin-password'];
const dataDir = resolve(values.data);

if (positionals[0] === 'reset-password') {
  const store = new Store(dataDir);
  const password = await new Auth(store).resetPassword((positionals[1] ?? '').trim().toLowerCase());
  store.close();
  console.log(password ? `New password: ${password}` : 'No account with this email.');
  process.exitCode = password ? 0 : 1;
} else {
  const server = await startLocalServer({ dataDir, host: values.host, port: Number(values.port), adminPassword });
  const hosts = values.host === '0.0.0.0'
    ? Object.values(networkInterfaces()).flat().filter((entry) => entry?.family === 'IPv4').map((entry) => entry!.address)
    : [values.host];
  console.log(`Nimbalyst local server is running. Data: ${dataDir}`);
  for (const host of hosts) console.log(`  http://${host}:${server.port}`);
  console.log(`Manage users and organizations: http://${hosts.at(-1)}:${server.port}/admin`
    + (adminPassword === DEFAULT_ADMIN_PASSWORD ? ` (password: ${DEFAULT_ADMIN_PASSWORD})` : ''));

  const stop = () => { void server.close().then(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
