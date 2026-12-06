import { loadConfig } from '../src/config.ts';
import { migrate, openDb } from '../src/infra/db.ts';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const ran = migrate(db);
console.log(ran.length ? `applied: ${ran.join(', ')}` : 'database is up to date');
db.close();
