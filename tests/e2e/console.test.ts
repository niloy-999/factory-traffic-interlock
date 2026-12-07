// Browser E2E (Playwright + Chromium) against the real server, real clock and embedded worker.
// Run with: npm run test:e2e   (requires `npx playwright install chromium` once)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { App } from '../../src/app/service.ts';
import { Auth } from '../../src/app/auth.ts';
import { SystemClock } from '../../src/infra/clock.ts';
import { migrate, openDb } from '../../src/infra/db.ts';
import { createHttpServer } from '../../src/http/server.ts';
import { WorkerLoop } from '../../src/worker.ts';
import { tmpDbPath } from '../integration/helpers.ts';

const PW = 'e2e-password-123';
// fileURLToPath (not URL.pathname): the latter keeps %20 for spaces and breaks in folders like "my projects/".
let SHOTS: string | null = fileURLToPath(new URL('../../docs/screenshots/', import.meta.url));
try { mkdirSync(SHOTS, { recursive: true }); } catch { SHOTS = null; } // read-only checkout: skip screenshots, never fail the test
const shot = async (page: any, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}${name}.png` }); };

let chromium: any;
try { ({ chromium } = await import('playwright')); } catch { /* handled below */ }

test('operator console end-to-end', { timeout: 120_000 }, async (t) => {
  if (!chromium) return t.skip('playwright is not installed');
  let browser: any;
  try { browser = await chromium.launch(); } catch (e) { return t.skip(`chromium not available: ${(e as Error).message.split('\n')[0]}`); }

  const db = openDb(tmpDbPath()); migrate(db);
  const clock = new SystemClock(); const app = new App(db, clock); const auth = new Auth(db, clock);
  for (const [u, r] of [['admin', 'ADMIN'], ['supervisor', 'SUPERVISOR'], ['operator', 'OPERATOR'], ['viewer', 'VIEWER']] as const) auth.createOperator(u, PW, r);
  app.createJunction({ code: 'JCT-E2E', name: 'E2E junction', config: { min_green_ms: 1000, controller_sim: { behavior: 'AUTO_ACK', ack_delay_ms: 100 } } }, { actor: 'seed', correlationId: 's' });
  const worker = new WorkerLoop(app, 100); worker.start();
  const server = createHttpServer(app, auth, { rateLimit: { enabled: false, login: 100, command: 1000, telemetry: 1000 }, sseIntervalMs: 100 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const errors: string[] = [];
  const newPage = async (user: string) => {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e: Error) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m: any) => { if (m.type() === 'error' && !/401|Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`); });
    await page.goto(base);
    await page.fill('[name=username]', user); await page.fill('[name=password]', PW); await page.click('#login-form button');
    await page.waitForSelector('#shell:not([hidden])');
    return page;
  };

  try {
    // ---- login failure
    const bad = await (await browser.newContext()).newPage();
    await bad.goto(base); await bad.fill('[name=username]', 'admin'); await bad.fill('[name=password]', 'wrong-wrong'); await bad.click('#login-form button');
    await bad.waitForSelector('#login-error:not(:empty)');
    assert.match(await bad.textContent('#login-error'), /Invalid username or password/);

    // ---- supervisor: overview, live monitor, simulation
    const p = await newPage('supervisor');
    await p.waitForSelector('#ov-j >> text=JCT-E2E');
    await shot(p, 'overview');
    await p.click('nav >> text=Live Monitor');
    await p.waitForSelector('svg.inter');
    // actual becomes known after the controller ACK, then ALL_RED -> GREEN after the mandatory 2 s
    await p.waitForFunction(() => /GREEN/.test(document.querySelector('#mon')?.textContent ?? '') && !/UNKNOWN/.test(document.querySelector('#mon table')?.textContent ?? '') && !/awaiting confirmation/.test(document.querySelector('#mon')?.textContent ?? ''), null, { timeout: 15_000 });
    await shot(p, 'live-monitor');

    // send an EAST arrival via the simulation page -> UI must show the queue and then run YELLOW -> ALL-RED -> GREEN(EW) WITHOUT a reload
    await p.click('nav >> text=Traffic Simulation');
    await p.fill('[name=vid]', 'E2E-TRUCK-1'); await p.selectOption('[name=dir]', 'EAST'); await p.click('#tsend');
    await p.waitForSelector('#slog >> text=ACCEPTED');
    await p.click('nav >> text=Live Monitor');
    await p.waitForFunction(() => /YELLOW/.test(document.querySelector('#mon')?.textContent ?? ''), null, { timeout: 10_000 });
    await p.waitForFunction(() => /EAST_WEST/.test(document.querySelector('#mon dl')?.textContent ?? '') && /GREEN/.test(document.querySelector('#mon dl')?.textContent ?? ''), null, { timeout: 20_000 });
    const st = app.stateView('JCT-E2E');
    assert.deepEqual([st.phase.stage, st.phase.group], ['GREEN', 'EAST_WEST']);

    // duplicate event id -> idempotent, visible in the log
    await p.click('nav >> text=Traffic Simulation');
    await p.fill('[name=vid]', 'E2E-DUP'); await p.fill('[name=eid]', 'fixed-event-id'); await p.click('#tsend'); await p.waitForSelector('#slog >> text=ACCEPTED');
    await p.fill('[name=vid]', 'E2E-DUP'); await p.fill('[name=eid]', 'fixed-event-id'); await p.fill('[name=seq]', '1'); await p.click('#tsend'); await p.waitForSelector('#slog >> text=DUPLICATE');
    await shot(p, 'simulation');

    // ---- operator control: confirmation dialog, then manual request accepted
    await p.click('nav >> text=Operator Control');
    await p.click('#m-ns'); await p.waitForSelector('dialog[open]'); await p.click('dialog button[value=yes]');
    await p.waitForSelector('#lastcmd >> text=202');
    await shot(p, 'operator-control');
    assert.equal(app.stateView('JCT-E2E').mode, 'MANUAL');
    await p.click('#m-auto'); await p.click('dialog button[value=yes]');
    await p.waitForFunction(() => /AUTOMATIC/.test(document.querySelector('#opstate')?.textContent ?? ''));

    // ---- controller offline -> DEGRADED banner appears live (SSE), controls disabled, then recovery
    await p.click('nav >> text=Controller');
    await p.click('[data-act=OFFLINE]'); await p.click('dialog button[value=yes]');
    await p.waitForSelector('#banner .alert.degraded');
    await shot(p, 'controller-degraded');
    await p.click('nav >> text=Operator Control');
    assert.equal(await p.isDisabled('#m-ns'), true);
    assert.match(await p.textContent('#opwhy'), /DEGRADED/);
    await p.click('nav >> text=Controller');
    await new Promise((r) => setTimeout(r, 6500)); // fail-safe: YELLOW(5s) -> ALL_RED
    await p.click('[data-act=ONLINE]');
    await p.waitForFunction(() => !document.querySelector('#banner .alert.degraded'), null, { timeout: 15_000 });
    assert.notEqual(app.stateView('JCT-E2E').mode, 'DEGRADED');

    // ---- audit: filter + drawer
    await p.click('nav >> text=Audit & History');
    await p.selectOption('#afilter [name=type]', 'STAGE_CHANGED'); await p.click('#afilter button.primary');
    await p.waitForFunction(() => { const r = [...document.querySelectorAll('#arows tr[data-i]')]; return r.length > 0 && r.every((x) => /STAGE_CHANGED/.test(x.textContent ?? '')); }, null, { timeout: 10_000 });
    await p.click('#arows tr[data-i]'); await p.waitForSelector('#drawer:not([hidden]) pre.json');
    await shot(p, 'audit');

    // ---- admin creates a SECOND junction through the UI and switches to it
    const a = await newPage('admin');
    await a.click('nav >> text=Junctions');
    await a.fill('#jform [name=code]', 'JCT-E2E-2'); await a.fill('#jform [name=name]', 'Second junction');
    await a.click('#jcreate'); await a.waitForSelector('#jlist >> text=JCT-E2E-2');
    assert.equal(app.listJunctions().length, 2);
    await a.click('nav >> text=Overview'); await a.waitForSelector('#ov-j >> text=JCT-E2E-2');

    // ---- emergency from the UI preempts via the safe sequence (supervisor, on junction 1)
    await p.click('nav >> text=Operator Control');
    await p.click('#e-go'); await p.click('dialog button[value=yes]');
    await p.waitForSelector('#elist >> text=AMBULANCE-1');
    await p.waitForFunction(() => /EMERGENCY/.test(document.querySelector('#opstate')?.textContent ?? ''));
    await p.click('[data-clear]'); await p.waitForFunction(() => /No active emergencies/.test(document.querySelector('#elist')?.textContent ?? ''));

    // ---- one-click stress test: 5 simultaneous requests, all answered, state still safe
    await p.click('nav >> text=Traffic Simulation');
    await p.click('#stress'); await p.click('dialog button[value=yes]');
    await p.waitForFunction(() => document.querySelectorAll('#slog tr').length >= 5 && /Controller NACK/.test(document.querySelector('#slog')?.textContent ?? ''), null, { timeout: 15_000 });
    await shot(p, 'stress-test');
    const afterStress = app.stateView('JCT-E2E');
    for (const [x, y] of [['NORTH', 'EAST'], ['SOUTH', 'WEST'], ['NORTH', 'WEST'], ['SOUTH', 'EAST']] as const) {
      assert.ok(!(afterStress.desired_state[x] !== 'RED' && afterStress.desired_state[y] !== 'RED'), 'never two conflicting non-RED approaches');
    }

    // ---- backend / SSE disconnection: banner appears, polling resumes, console recovers on its own
    await p.context().setOffline(true);
    await p.waitForSelector('#banner >> text=Backend unreachable', { timeout: 15_000 });
    await p.context().setOffline(false);
    await p.waitForFunction(() => !/Backend unreachable/.test(document.querySelector('#banner')?.textContent ?? '') && /SSE: LIVE/.test(document.querySelector('#chips')?.textContent ?? ''), null, { timeout: 25_000 });

    // ---- viewer: read-only, with visible reasons
    const v = await newPage('viewer');
    await v.click('nav >> text=Operator Control');
    assert.equal(await v.isDisabled('#m-ew'), true);
    assert.match(await v.textContent('#opwhy'), /cannot issue manual commands/);
    await v.click('nav >> text=Traffic Simulation');
    assert.equal(await v.isDisabled('#tsend'), true);

    // ---- accessibility basics
    assert.equal(await p.getAttribute('nav', 'aria-label'), 'Primary');
    assert.ok(await p.$('a.skip'));
    assert.deepEqual(errors, [], errors.join('\n'));
  } finally {
    await browser.close(); worker.stop(); server.closeAllConnections(); server.close(); db.close();
  }
});
