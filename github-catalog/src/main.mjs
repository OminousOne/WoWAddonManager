import { createApi } from './api.mjs';
import { openReader } from './store.mjs';

const listen = process.env.LEDGER_CATALOG_BIND ?? '127.0.0.1';
const port = Number(process.env.LEDGER_CATALOG_PORT ?? '8787');
const path = process.env.LEDGER_CATALOG_DB ?? 'var/catalog.sqlite';
if (!['127.0.0.1', '0.0.0.0'].includes(listen) || !Number.isInteger(port) || port < 1024 || port > 65535) {
  console.error('Invalid catalogue bind address or port');
  process.exit(1);
}
try {
  const db = openReader(path);
  const server = createApi(db);
  server.on('error', () => { console.error('Cannot start the catalogue read API'); process.exit(1); });
  server.listen(port, listen, () => console.log(`Catalogue read API listening on ${listen}:${port}`));
  const stop = () => server.close(() => db.close());
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch {
  console.error('Cannot open an initialized catalogue database');
  process.exitCode = 1;
}
