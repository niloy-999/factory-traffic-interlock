/**
 * Development / demo seed. Idempotent.
 *  - Creates demo users (admin, supervisor, operator, viewer) with the password from DEMO_PASSWORD.
 *    If DEMO_PASSWORD is not set a random one is generated and printed ONCE (never stored in plain text).
 *  - Creates demo junctions JCT-A and JCT-B through the normal application path (nothing is hardcoded in the domain).
 */
import { randomBytes } from 'node:crypto';
import { App } from '../src/app/service.ts';
import { Auth } from '../src/app/auth.ts';
import type { Role } from '../src/app/auth.ts';
import { loadConfig } from '../src/config.ts';
import { SystemClock } from '../src/infra/clock.ts';
import { migrate, openDb } from '../src/infra/db.ts';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
migrate(db);
const clock = new SystemClock();
const auth = new Auth(db, clock);
const app = new App(db, clock);

let password = process.env.DEMO_PASSWORD;
let generated = false;
if (!password) { password = randomBytes(9).toString('base64url'); generated = true; }
let created = 0;
for (const [username, role] of [['admin', 'ADMIN'], ['supervisor', 'SUPERVISOR'], ['operator', 'OPERATOR'], ['viewer', 'VIEWER']] as [string, Role][]) {
  const exists = db.prepare('SELECT 1 FROM operators WHERE username = ?').get(username);
  if (!exists) { auth.createOperator(username, password, role); created++; }
}
for (const [code, name] of [['JCT-A', 'Junction A - Main Gate'], ['JCT-B', 'Junction B - Loading Bay']] as [string, string][]) {
  if (!db.prepare('SELECT 1 FROM junctions WHERE code = ?').get(code)) {
    app.createJunction({ code, name }, { actor: 'seed', correlationId: 'seed' });
    console.log(`created junction ${code}`);
  }
}
if (created) {
  console.log(`created ${created} demo user(s): admin / supervisor / operator / viewer`);
  console.log(generated ? `generated demo password (shown once): ${password}` : 'password taken from DEMO_PASSWORD');
} else {
  console.log('demo users already exist (passwords unchanged)');
}
db.close();
