// Operator console - zero-build ES module. All state shown comes from the backend; the UI never writes signal states
// and never infers "actual" from "desired".
const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour12: false }) + '.' + String(new Date(iso).getMilliseconds()).padStart(3, '0') : '-');
const fmtDT = (iso) => (iso ? new Date(iso).toLocaleString([], { hour12: false }) : '-');
const short = (s, n = 8) => (s ? String(s).slice(0, n) : '-');

// ---------------------------------------------------------------- state
const S = {
  token: sessionStorage.getItem('token'), user: JSON.parse(sessionStorage.getItem('user') || 'null'),
  sel: sessionStorage.getItem('junction'), view: 'overview', overview: null, st: null, queues: null, ctl: null,
  conn: { api: 'unknown', sse: 'down' }, skew: 0, busy: new Set(), lastHeartbeat: null,
};
const ROLE_CAN = {
  VIEWER: ['read'], OPERATOR: ['read', 'telemetry', 'manual', 'auto', 'controller'],
  SUPERVISOR: ['read', 'telemetry', 'emergency', 'manual', 'auto', 'reconcile', 'controller'],
  ADMIN: ['read', 'create', 'configure', 'telemetry', 'emergency', 'manual', 'auto', 'reconcile', 'controller'],
};
const can = (p) => !!S.user && ROLE_CAN[S.user.role].includes(p);

// ---------------------------------------------------------------- api client
async function api(method, path, body, opts = {}) {
  const corr = opts.corr || uuid();
  let res;
  try {
    res = await fetch(path, {
      method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(S.token ? { authorization: `Bearer ${S.token}` } : {}), 'x-correlation-id': corr },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    S.conn.api = 'down'; renderChips();
    throw Object.assign(new Error('Backend unreachable'), { network: true });
  }
  S.conn.api = 'up';
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (res.status === 401 && S.token && !opts.noAuthRedirect) { logout(); throw Object.assign(new Error('Session expired'), { status: 401 }); }
  return { status: res.status, ok: res.ok, data, corr };
}
const errText = (r) => (r.data?.error ? `${r.data.error.message}${r.data.error.details ? ': ' + [].concat(r.data.error.details).join('; ') : ''}` : r.data?.code ? `${r.data.code}` : `HTTP ${r.status}`);

function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`; el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}

function confirmDialog(title, body, okLabel = 'Confirm', danger = false) {
  return new Promise((resolve) => {
    const d = $('#dlg');
    d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2><p>${body}</p><div class="row" style="justify-content:flex-end"><button class="btn" value="no">Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" value="yes" autofocus>${esc(okLabel)}</button></div></form>`;
    d.addEventListener('close', () => resolve(d.returnValue === 'yes'), { once: true });
    d.showModal();
  });
}

async function guarded(key, btn, fn) {
  if (S.busy.has(key)) return;
  S.busy.add(key);
  if (btn) { btn.disabled = true; btn.classList.add('busy'); }
  try { return await fn(); } catch (e) { if (!e.status) toast(e.message, 'error'); } finally {
    S.busy.delete(key);
    if (btn) { btn.classList.remove('busy'); btn.disabled = false; }
    render();
  }
}

// ---------------------------------------------------------------- session
function setSession(token, user) {
  S.token = token; S.user = user;
  token ? sessionStorage.setItem('token', token) : sessionStorage.removeItem('token');
  user ? sessionStorage.setItem('user', JSON.stringify(user)) : sessionStorage.removeItem('user');
}
function logout() {
  if (S.token) fetch('/api/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${S.token}` } }).catch(() => {});
  setSession(null, null); stopStream(); showLogin();
}
function showLogin() { $('#shell').hidden = true; $('#login').hidden = false; $('#login-form [name=username]').focus(); }

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('#login-error').textContent = '';
  try {
    const r = await api('POST', '/api/auth/login', { username: f.get('username'), password: f.get('password') }, { noAuthRedirect: true });
    if (!r.ok) { $('#login-error').textContent = r.status === 429 ? 'Too many attempts - wait a minute.' : 'Invalid username or password.'; return; }
    setSession(r.data.token, r.data.user); e.target.reset(); boot();
  } catch (err) { $('#login-error').textContent = err.message; }
});
$('#logout').addEventListener('click', logout);

// ---------------------------------------------------------------- realtime: SSE with backoff, polling fallback
let streamAbort = null; let backoff = 1000; let pollTimer = null; let refreshTimer = null;
async function startStream() {
  stopStream();
  streamAbort = new AbortController();
  const sig = streamAbort.signal;
  (async function loop() {
    while (!sig.aborted) {
      try {
        const res = await fetch('/api/stream', { headers: { authorization: `Bearer ${S.token}` }, signal: sig });
        if (res.status === 401) { logout(); return; }
        if (!res.ok || !res.body) throw new Error('stream failed');
        S.conn.sse = 'up'; backoff = 1000; renderChips(); scheduleRefresh();
        const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); if (chunk.includes('event: update')) scheduleRefresh(); }
        }
      } catch (e) { if (sig.aborted) return; }
      S.conn.sse = 'down'; renderChips();
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 15000);
    }
  })();
  // polling fallback: fast while SSE is down, slow safety net while it is up
  pollTimer = setInterval(() => { if (S.conn.sse !== 'up') scheduleRefresh(); }, 3000);
  setInterval(() => { if (S.conn.sse === 'up') scheduleRefresh(); }, 15000);
}
function stopStream() { streamAbort?.abort(); clearInterval(pollTimer); S.conn.sse = 'down'; }
function scheduleRefresh() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 120); }

// ---------------------------------------------------------------- data loading
async function refresh() {
  if (!S.token) return;
  try {
    const ov = await api('GET', '/api/overview');
    if (!ov.ok) return;
    S.overview = ov.data;
    S.skew = Date.parse(ov.data.server_time) - Date.now();
    if (!S.sel || !ov.data.junctions.some((j) => j.id === S.sel)) { S.sel = ov.data.junctions[0]?.id ?? null; S.sel ? sessionStorage.setItem('junction', S.sel) : sessionStorage.removeItem('junction'); }
    if (S.sel && ['monitor', 'operator', 'simulation', 'controller', 'overview'].includes(S.view)) {
      const [st, q] = await Promise.all([api('GET', `/api/junctions/${S.sel}/state`), api('GET', `/api/junctions/${S.sel}/queues`)]);
      if (st.ok) S.st = st.data; if (q.ok) S.queues = q.data;
      if (S.view === 'controller') { const c = await api('GET', `/api/junctions/${S.sel}/controller`); if (c.ok) { S.ctl = c.data; S.lastHeartbeat = S.ctl.acks.find((a) => a.accepted)?.received_at ?? S.lastHeartbeat; } }
    }
    if (S.view === 'audit') await views.audit.load?.();
  } catch (e) { /* connectivity banner shows it */ }
  render();
}
const serverNow = () => Date.now() + S.skew;

// ---------------------------------------------------------------- shared UI helpers
const SIG_ICON = { GREEN: '\u25B2', YELLOW: '\u25D0', RED: '\u25A0', UNKNOWN: '?' };
const sig = (state) => { const s = state || 'UNKNOWN'; return `<span class="sig ${s}"><span aria-hidden="true">${SIG_ICON[s]}</span> ${s}</span>`; };
const modeChip = (m) => `<span class="mode ${m}">${m}</span>`;
const DIRS = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const NAV = [['overview', 'Overview', '\u25A6'], ['junctions', 'Junctions', '\u271A'], ['monitor', 'Live Monitor', '\u25C9'], ['simulation', 'Traffic Simulation', '\u21C4'],
  ['operator', 'Operator Control', '\u2699'], ['controller', 'Controller', '\u25A3'], ['audit', 'Audit & History', '\u2630'], ['settings', 'Settings', '\u2692']];

function renderChips() {
  const c = S.conn; const st = S.st;
  const chip = (label, ok, text) => `<span class="chip ${ok === true ? 'ok' : ok === false ? 'bad' : 'warnc'}" title="${esc(label)}"><span aria-hidden="true">${ok === true ? '\u25CF' : ok === false ? '\u2716' : '\u25CB'}</span> ${esc(label)}: ${esc(text)}</span>`;
  $('#chips').innerHTML = chip('API', c.api === 'up' ? true : c.api === 'down' ? false : null, c.api.toUpperCase()) +
    chip('SSE', c.sse === 'up' ? true : c.sse === 'down' ? false : null, c.sse === 'up' ? 'LIVE' : 'POLLING') +
    chip('Controller', st ? st.controller.status === 'ONLINE' : null, st ? st.controller.status : 'n/a');
}
function renderBanner() {
  const st = S.st; let html = '';
  if (S.conn.api === 'down') html += `<div class="alert offline">Backend unreachable. Showing last known data; controls are disabled. Retrying automatically.</div>`;
  if (st && st.mode === 'DEGRADED') html += `<div class="alert degraded">&#9888; DEGRADED / FAIL-SAFE on ${esc(st.junction.code)} - reason: ${esc(st.degraded.reason)}. Scheduling and manual intents are inhibited until the controller is reconciled. The plan is held at ALL-RED.</div>`;
  else if (st && st.diverged && st.phase.awaiting_controller_confirmation) html += `<div class="alert info">Waiting for the controller to confirm the latest command on ${esc(st.junction.code)}. The lamps shown as ACTUAL are the last confirmed state.</div>`;
  else if (st && st.diverged) html += `<div class="alert degraded">&#9888; Desired and actual signal states DIVERGE on ${esc(st.junction.code)}.</div>`;
  $('#banner').innerHTML = html;
}
function renderNav() {
  $('#nav').innerHTML = NAV.map(([id, label, ic]) => `<a href="#/${id}" ${S.view === id ? 'aria-current="page"' : ''}><span aria-hidden="true">${ic}</span> ${label}</a>`).join('');
}
function renderTop() {
  const sel = $('#junction-select'); const js = S.overview?.junctions ?? [];
  sel.innerHTML = js.map((j) => `<option value="${esc(j.id)}" ${j.id === S.sel ? 'selected' : ''}>${esc(j.code)} - ${esc(j.name)}</option>`).join('') || '<option>(none)</option>';
  $('#whoami').textContent = S.user ? `${S.user.username} [${S.user.role}]` : '';
}
$('#junction-select').addEventListener('change', (e) => { S.sel = e.target.value; sessionStorage.setItem('junction', S.sel); S.st = null; S.queues = null; S.ctl = null; refresh(); });

// ---------------------------------------------------------------- router
const views = {};
let mountedView = null;
function route() {
  const v = (location.hash.replace(/^#\//, '') || 'overview').split('?')[0];
  S.view = views[v] ? v : 'overview';
  mountedView = null;
  $('#drawer').hidden = true;
  if (S.view !== 'simulation') stopRandom();
  render(); refresh();
}
window.addEventListener('hashchange', route);

function render() {
  if (!S.user) return;
  renderNav(); renderTop(); renderChips(); renderBanner();
  const root = $('#main');
  const v = views[S.view];
  if (mountedView !== S.view) { root.innerHTML = v.skeleton(); v.mount?.(root); mountedView = S.view; }
  v.update?.(root);
  tick();
}
// countdown ticker (purely presentational; authoritative deadlines come from the server)
function tick() {
  for (const el of document.querySelectorAll('[data-countdown]')) {
    const ms = Date.parse(el.dataset.countdown) - serverNow();
    el.textContent = ms > 0 ? `${(ms / 1000).toFixed(1)}s` : 'elapsed';
  }
  const bar = $('#stage-bar > span');
  if (bar && S.st?.phase.minimum_ends_at) {
    const total = S.st.phase.minimum_ms; const left = Date.parse(S.st.phase.minimum_ends_at) - serverNow();
    bar.style.width = `${Math.max(0, Math.min(100, ((total - left) / total) * 100))}%`;
  }
}
setInterval(tick, 250);

function boot() {
  $('#login').hidden = true; $('#shell').hidden = false;
  if (!location.hash) location.hash = '#/overview';
  startStream(); route();
}

// ================================================================ OVERVIEW
views.overview = {
  skeleton: () => `<h1>System overview</h1><p class="muted">Simulation / assessment prototype - not a certified industrial traffic controller.</p>
    <div id="ov-tiles" class="grid cols-4"><div class="skeleton" style="height:90px"></div><div class="skeleton" style="height:90px"></div><div class="skeleton" style="height:90px"></div><div class="skeleton" style="height:90px"></div></div>
    <h2 style="margin-top:1.2rem">Junctions</h2><div id="ov-j" class="grid cols-2"></div>
    <h2 style="margin-top:1.2rem">Recent events</h2><div class="card tablewrap"><table><thead><tr><th>Time</th><th>Junction</th><th>Type</th><th>Outcome</th><th>Actor</th><th>Reason</th></tr></thead><tbody id="ov-ev"></tbody></table></div>`,
  mount(root) {
    root.addEventListener('click', (e) => { const a = e.target.closest('[data-jct]'); if (a) { S.sel = a.dataset.jct; sessionStorage.setItem('junction', S.sel); location.hash = '#/monitor'; } });
  },
  update(root) {
    const ov = S.overview; if (!ov) return;
    const t = ov.totals;
    const tile = (label, n, cls = '') => `<div class="card tile"><div class="muted">${label}</div><div class="num ${cls}">${n}</div></div>`;
    $('#ov-tiles', root).innerHTML = tile('Junctions', t.junctions) + tile('Healthy', t.healthy, 'ok') + tile('Degraded / fail-safe', t.degraded, t.degraded ? 'warnc' : '') +
      tile('Queued vehicles', t.queued_vehicles) + tile('Active emergencies', t.active_emergencies, t.active_emergencies ? 'bad' : '') +
      tile('Pending controller commands', t.pending_controller_commands) + tile('Controllers offline', t.controllers_offline, t.controllers_offline ? 'bad' : '') + tile('Outbox backlog', t.outbox_backlog);
    $('#ov-j', root).innerHTML = ov.junctions.map((j) => `<div class="card"><div class="row spread"><h2>${esc(j.code)} <span class="muted">${esc(j.name)}</span></h2>${modeChip(j.mode)}</div>
      <div class="row"><span>Stage:</span> ${sig(j.stage === 'GREEN' ? 'GREEN' : j.stage === 'YELLOW' ? 'YELLOW' : 'RED')} <span class="mono">${esc(j.stage)}${j.group ? ' ' + esc(j.group) : ''}</span></div>
      <div class="row"><span>Controller: <strong class="${j.controller_status === 'ONLINE' ? 'ok' : 'bad'}">${esc(j.controller_status)}</strong></span><span>Actual state: <strong>${j.actual_known ? 'known' : 'UNKNOWN'}</strong></span><span>Queued: <strong>${j.queued}</strong></span>${j.emergencies ? `<span class="bad">&#9888; ${j.emergencies} emergency</span>` : ''}</div>
      ${j.degraded_reason ? `<p class="why">Degraded: ${esc(j.degraded_reason)}</p>` : ''}
      <button class="btn small" data-jct="${esc(j.id)}">Open live monitor</button></div>`).join('') || '<div class="card muted">No junctions yet. An ADMIN can create one under Junctions.</div>';
    $('#ov-ev', root).innerHTML = ov.recent_events.map((e) => `<tr><td class="mono">${fmtTime(e.timestamp)}</td><td>${esc(e.junction_code)}</td><td class="mono">${esc(e.type)}</td><td>${esc(e.outcome)}</td><td>${esc(e.actor)}</td><td>${esc(e.reason)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No events yet.</td></tr>';
  },
};

// ================================================================ JUNCTIONS (create / configure)
const CFG_FIELDS = [['yellow_ms', 'YELLOW ms (min 5000)'], ['all_red_ms', 'ALL-RED ms (min 2000)'], ['min_green_ms', 'Min green ms'], ['max_green_ms', 'Max green ms'], ['manual_expiry_ms', 'Manual expiry ms'], ['ack_timeout_ms', 'Controller ACK timeout ms']];
views.junctions = {
  skeleton: () => `<h1>Junctions</h1><div id="jlist" class="grid cols-2"></div>
    <h2 style="margin-top:1.2rem">Create junction</h2>
    <form id="jform" class="card grid cols-4"><label>Code<input name="code" required pattern="[A-Za-z0-9_\\-]{1,64}" placeholder="JCT-C"></label><label>Name<input name="name" required maxlength="200" placeholder="Junction C - Dock 3"></label>
    ${CFG_FIELDS.map(([k, l]) => `<label>${l}<input name="${k}" type="number" min="0" placeholder="default"></label>`).join('')}
    <label>Controller simulator<select name="behavior"><option value="">default (AUTO_ACK)</option><option>AUTO_ACK</option><option>AUTO_NACK</option><option>MANUAL</option><option>SILENT</option></select></label>
    <div style="grid-column:1/-1"><button class="btn primary" id="jcreate">Create junction</button> <span id="jwhy" class="why"></span> <span id="jerr" class="error"></span></div></form>
    <h2 style="margin-top:1.2rem">Configure selected junction</h2>
    <form id="cform" class="card grid cols-4">${CFG_FIELDS.map(([k, l]) => `<label>${l}<input name="${k}" type="number" min="0"></label>`).join('')}
    <label>Weight: queue<input name="w_queue" type="number" step="any" min="0"></label><label>Weight: priority<input name="w_priority" type="number" step="any" min="0"></label>
    <label>Weight: wait<input name="w_wait" type="number" step="any" min="0"></label><label>Weight: starvation<input name="w_starvation" type="number" step="any" min="0"></label>
    <label>Controller simulator<select name="behavior"><option value="">unchanged</option><option>AUTO_ACK</option><option>AUTO_NACK</option><option>MANUAL</option><option>SILENT</option></select></label><label>Sim ACK delay ms<input name="ack_delay_ms" type="number" min="0"></label>
    <div style="grid-column:1/-1"><button class="btn primary" id="csave">Save changes</button> <span id="cwhy" class="why"></span> <span id="cerr" class="error"></span><p class="muted">Changes to timing/weights are refused while the junction is in YELLOW/ALL-RED. YELLOW/ALL-RED can never go below 5000/2000 ms.</p></div></form>`,
  mount(root) {
    const num = (f, k) => { const v = f.get(k); return v === '' || v === null ? undefined : Number(v); };
    $('#jform', root).addEventListener('submit', (e) => {
      e.preventDefault(); const f = new FormData(e.target);
      guarded('jcreate', $('#jcreate', root), async () => {
        const config = {}; for (const [k] of CFG_FIELDS) { const v = num(f, k); if (v !== undefined) config[k] = v; }
        if (f.get('behavior')) config.controller_sim = { behavior: f.get('behavior') };
        const r = await api('POST', '/api/junctions', { code: f.get('code'), name: f.get('name'), ...(Object.keys(config).length ? { config } : {}) });
        $('#jerr', root).textContent = r.ok ? '' : errText(r);
        if (r.ok) { toast(`Junction ${f.get('code')} created`, 'success'); e.target.reset(); S.sel = r.data.junction.id; sessionStorage.setItem('junction', S.sel); await refresh(); }
      });
    });
    $('#cform', root).addEventListener('submit', (e) => {
      e.preventDefault(); const f = new FormData(e.target);
      guarded('csave', $('#csave', root), async () => {
        const body = {}; for (const [k] of CFG_FIELDS) { const v = num(f, k); if (v !== undefined) body[k] = v; }
        const w = {}; for (const k of ['queue', 'priority', 'wait', 'starvation']) { const v = num(f, 'w_' + k); if (v !== undefined) w[k] = v; }
        if (Object.keys(w).length) body.weights = w;
        const sim = {}; if (f.get('behavior')) sim.behavior = f.get('behavior'); const d = num(f, 'ack_delay_ms'); if (d !== undefined) sim.ack_delay_ms = d;
        if (Object.keys(sim).length) body.controller_sim = sim;
        if (!Object.keys(body).length) { $('#cerr', root).textContent = 'Nothing to change.'; return; }
        const r = await api('PATCH', `/api/junctions/${S.sel}/config`, body);
        $('#cerr', root).textContent = r.ok ? '' : errText(r);
        if (r.ok) { toast('Configuration saved', 'success'); e.target.reset(); await loadConfig(root); }
      });
    });
  },
  update(root) {
    $('#jlist', root).innerHTML = (S.overview?.junctions ?? []).map((j) => `<div class="card"><div class="row spread"><strong>${esc(j.code)}</strong>${modeChip(j.mode)}</div><div>${esc(j.name)}</div><div class="muted mono">${esc(j.id)}</div></div>`).join('');
    const adm = can('create'); const cfg = can('configure');
    $('#jcreate', root).disabled = !adm || S.busy.has('jcreate'); $('#jwhy', root).textContent = adm ? '' : 'Only ADMIN can create junctions.';
    $('#csave', root).disabled = !cfg || S.busy.has('csave') || !S.sel; $('#cwhy', root).textContent = cfg ? '' : 'Only ADMIN can change configuration.';
    if (S.sel && root.dataset.cfgFor !== S.sel) { root.dataset.cfgFor = S.sel; loadConfig(root); }
  },
};
async function loadConfig(root) {
  if (!S.sel) return; const r = await api('GET', `/api/junctions/${S.sel}`); if (!r.ok) return;
  const c = r.data.config; const f = $('#cform', root); if (!f) return;
  for (const [k] of CFG_FIELDS) f.elements[k].placeholder = String(c[k]);
  for (const k of ['queue', 'priority', 'wait', 'starvation']) f.elements['w_' + k].placeholder = String(c.weights[k]);
  f.elements.ack_delay_ms.placeholder = String(c.controller_sim.ack_delay_ms);
}

// ================================================================ LIVE MONITOR
const COL = { GREEN: '#3ddc84', YELLOW: '#ffb020', RED: '#ff5c5c', UNKNOWN: '#6b7380' };
const CAR_COL = { EMERGENCY: '#ff5c5c', TRUCK: '#5aa9ff', FORKLIFT: '#ffb020', EMPLOYEE_VEHICLE: '#9aa5b4' };
const CAR_LET = { EMERGENCY: 'E', TRUCK: 'T', FORKLIFT: 'F', EMPLOYEE_VEHICLE: 'V' };

function lampRow(x, y, tag, state) {
  const s = state || 'UNKNOWN';
  return `<g><text x="${x}" y="${y + 4}" fill="#9aa5b4" font-size="10" font-family="monospace">${tag}</text><circle cx="${x + 34}" cy="${y}" r="8" fill="${COL[s]}" ${s === 'UNKNOWN' ? 'stroke-dasharray="3 2" fill-opacity=".25" stroke="#8b94a3"' : ''}/><text x="${x + 48}" y="${y + 4}" fill="#e6e9ee" font-size="11" font-family="monospace">${SIG_ICON[s]} ${s}</text></g>`;
}
function intersectionSVG(st, q) {
  const d = st?.desired_state ?? {}; const a = st?.actual_state ?? {}; const known = !!st?.actual_known;
  const panel = (dir, x, y) => `<g><rect x="${x}" y="${y}" width="150" height="62" rx="6" fill="#1c2128" stroke="#343d49"/><text x="${x + 8}" y="${y + 14}" fill="#9aa5b4" font-size="11" font-family="monospace">${dir} (${q?.counts?.[dir] ?? 0} waiting)</text>${lampRow(x + 8, y + 32, 'DES', d[dir])}${lampRow(x + 8, y + 52, 'ACT', known ? a[dir] : 'UNKNOWN')}</g>`;
  const cars = (dir) => {
    const list = q?.queues?.[dir] ?? []; let out = '';
    list.slice(0, 5).forEach((c, i) => {
      let x, y, w = 22, h = 28; if (dir === 'NORTH') { x = 232; y = 186 - i * 34; } else if (dir === 'SOUTH') { x = 266; y = 306 + i * 34; } else if (dir === 'EAST') { w = 28; h = 22; x = 312 + i * 34; y = 262; } else { w = 28; h = 22; x = 180 - i * 34; y = 236; }
      out += `<g><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" fill="${CAR_COL[c.vehicle_type]}"/><text x="${x + w / 2}" y="${y + h / 2 + 4}" fill="#000" font-size="12" font-weight="700" text-anchor="middle" font-family="monospace">${CAR_LET[c.vehicle_type]}</text></g>`;
    });
    if (list.length > 5) { const [tx, ty] = { NORTH: [232, 28], SOUTH: [266, 500], EAST: [480, 258], WEST: [10, 248] }[dir]; out += `<text x="${tx}" y="${ty}" fill="#e6e9ee" font-size="12" font-family="monospace">+${list.length - 5}</text>`; }
    return out;
  };
  const stage = st?.phase.stage; const gC = stage === 'GREEN' ? COL.GREEN : stage === 'YELLOW' ? COL.YELLOW : COL.RED;
  return `<svg class="inter" viewBox="0 0 520 520" role="img" aria-label="Intersection: desired and actual signals and waiting vehicles per approach"><title>Junction ${esc(st?.junction.code ?? '')}</title>
    <rect x="220" y="0" width="80" height="520" fill="#2a3038"/><rect x="0" y="220" width="520" height="80" fill="#2a3038"/><rect x="220" y="220" width="80" height="80" fill="#333a44"/>
    <line x1="260" y1="0" x2="260" y2="215" stroke="#555" stroke-dasharray="8 8"/><line x1="260" y1="305" x2="260" y2="520" stroke="#555" stroke-dasharray="8 8"/><line x1="0" y1="260" x2="215" y2="260" stroke="#555" stroke-dasharray="8 8"/><line x1="305" y1="260" x2="520" y2="260" stroke="#555" stroke-dasharray="8 8"/>
    <rect x="222" y="212" width="76" height="4" fill="${gC}"/><rect x="222" y="304" width="76" height="4" fill="${gC}"/><rect x="212" y="222" width="4" height="76" fill="${gC}"/><rect x="304" y="222" width="4" height="76" fill="${gC}"/>
    ${panel('NORTH', 312, 40)}${panel('SOUTH', 58, 418)}${panel('EAST', 366, 318)}${panel('WEST', 8, 136)}${DIRS.map(cars).join('')}
    <text x="260" y="266" fill="#e6e9ee" font-size="11" text-anchor="middle" font-family="monospace">${esc(stage ?? '')}</text></svg>`;
}
views.monitor = {
  skeleton: () => `<h1>Live monitor</h1><div id="mon" class="grid cols-2"><div class="skeleton" style="height:360px"></div><div class="skeleton" style="height:360px"></div></div>`,
  update(root) {
    const st = S.st; const q = S.queues; const el = $('#mon', root);
    if (!st) { if (!S.sel) el.innerHTML = '<div class="card muted">No junction selected. Create one under Junctions.</div>'; return; }
    const p = st.phase;
    const lamps = DIRS.map((d) => `<tr><td>${d}</td><td>${sig(st.desired_state[d])}</td><td>${sig(st.actual_known ? st.actual_state[d] : null)}</td><td>${q?.counts?.[d] ?? 0}</td></tr>`).join('');
    const tl = st.timeline.map((t) => `<li><span class="mono">${fmtTime(t.at)}</span> ${esc(t.from?.stage ?? '')} ${esc(t.from?.group ?? '')} &rarr; <strong>${esc(t.to?.stage ?? '')}</strong> ${esc(t.to?.group ?? t.to?.target ?? '')}<br><span class="muted">${esc(t.reason ?? '')}</span></li>`).join('') || '<li class="muted">No transitions yet.</li>';
    const scores = q ? Object.entries(q.scores).map(([g, s]) => `<tr><td>${g}</td><td>${s.count}</td><td class="mono">${s.queue}</td><td class="mono">${s.priority}</td><td class="mono">${s.wait.toFixed(1)}</td><td class="mono">${s.starvation.toFixed(1)}</td><td class="mono"><strong>${s.total.toFixed(1)}</strong></td></tr>`).join('') : '';
    el.innerHTML = `<div class="card">${intersectionSVG(st, q)}<p class="muted">DES = desired plan; ACT = confirmed by the controller (UNKNOWN until an ACK). Vehicles: E emergency, T truck, F forklift, V employee.</p></div>
      <div class="grid">
        <div class="card"><div class="row spread"><h2>${esc(st.junction.code)} ${modeChip(st.mode)}</h2><span class="tag">v${st.version}</span></div>
          <dl class="kv"><dt>Stage</dt><dd>${esc(p.stage)} ${esc(p.group ?? '')}${p.target ? ' &rarr; ' + esc(p.target) : ''}</dd>
          <dt>Entered</dt><dd>${fmtTime(p.entered_at)}</dd><dt>Controller confirmed</dt><dd>${p.confirmed_at ? fmtTime(p.confirmed_at) : '<span class="warnc">awaiting confirmation</span>'}</dd>
          <dt>Minimum dwell</dt><dd>${p.minimum_ms ? `${p.minimum_ms} ms - ${p.minimum_ends_at ? '<span data-countdown="' + esc(p.minimum_ends_at) + '"></span> left' : 'starts at controller ACK'}` : 'n/a (GREEN)'}</dd>
          <dt>Manual</dt><dd>${st.manual ? `${esc(st.manual.group)} until ${fmtTime(st.manual.expires_at)} (<span data-countdown="${esc(st.manual.expires_at)}"></span>)` : '-'}</dd>
          <dt>Emergency</dt><dd>${st.emergency ? `<span class="bad">&#9888; ${esc(st.emergency.vehicle_id)} from ${esc(st.emergency.direction)}</span>` : '-'}</dd>
          <dt>Degraded</dt><dd>${st.degraded.active ? `<span class="warnc">${esc(st.degraded.reason)}</span>` : '-'}</dd></dl>
          ${p.minimum_ms ? '<div class="bar" id="stage-bar" aria-hidden="true"><span></span></div>' : ''}</div>
        <div class="card"><h3>Signals</h3><table><thead><tr><th>Approach</th><th>Desired</th><th>Actual</th><th>Queue</th></tr></thead><tbody>${lamps}</tbody></table></div>
        <div class="card"><h3>Scheduler scores (higher wins)</h3><table><thead><tr><th>Group</th><th>Cnt</th><th>Queue</th><th>Prio</th><th>Wait</th><th>Starv.</th><th>Total</th></tr></thead><tbody>${scores}</tbody></table></div>
        <div class="card"><h3>Recent stage changes</h3><ul class="timeline">${tl}</ul></div>
      </div>`;
  },
};

// ================================================================ helpers for sending telemetry / commands
const seqKey = (v) => `${S.sel}:${v}`;
const seqs = () => JSON.parse(sessionStorage.getItem('seqs') || '{}');
function nextSeq(vid) { const m = seqs(); return (m[seqKey(vid)] ?? 0) + 1; }
function bumpSeq(vid, n) { const m = seqs(); m[seqKey(vid)] = Math.max(m[seqKey(vid)] ?? 0, n); sessionStorage.setItem('seqs', JSON.stringify(m)); }
async function sendTelemetry(o) {
  const body = { event_id: o.event_id || uuid(), junction_id: S.sel, vehicle_id: o.vehicle_id, vehicle_type: o.vehicle_type, event_type: o.event_type, direction: o.direction, sequence_no: o.sequence_no ?? nextSeq(o.vehicle_id), timestamp: new Date().toISOString() };
  const t0 = performance.now(); const r = await api('POST', '/api/telemetry/events', body, { corr: o.corr });
  if (r.status === 201 || r.status === 200 || r.status === 409) bumpSeq(o.vehicle_id, body.sequence_no);
  return { r, body, ms: Math.round(performance.now() - t0) };
}
const simLog = [];
function logSim(label, res) {
  const r = res.r; const out = r.data?.status ?? r.data?.code ?? r.data?.error?.code ?? '-';
  simLog.unshift({ at: new Date().toISOString(), label, http: r.status, out, reason: r.data?.reason ?? r.data?.error?.message ?? r.data?.message ?? '', corr: r.corr, id: res.body?.event_id ?? r.data?.command_id ?? '', ms: res.ms ?? 0 });
  simLog.length = Math.min(simLog.length, 60);
}
// deterministic PRNG so a "random traffic" run can be repeated from its seed
function mulberry32(a) { return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
let randTimer = null; let rnd = null; let rndN = 0;
const TYPES = ['EMPLOYEE_VEHICLE', 'FORKLIFT', 'TRUCK', 'EMERGENCY'];
const optsHtml = (a) => a.map((x) => `<option>${x}</option>`).join('');
const stopRandom = () => { clearInterval(randTimer); randTimer = null; };

views.simulation = {
  skeleton: () => `<h1>Traffic simulation</h1><p class="muted">Sends the same telemetry events a sensor would. Sequence numbers are per vehicle and auto-incremented; each request gets a fresh idempotency <code>event_id</code>.</p>
  <div class="grid cols-2">
   <form id="tform" class="card grid" style="grid-template-columns:1fr 1fr"><h2 style="grid-column:1/-1">Single event</h2>
    <label>Vehicle ID<input name="vid" required value="TRUCK-1" pattern="[A-Za-z0-9_.:\\-]{1,128}"></label>
    <label>Vehicle type<select name="type">${optsHtml(TYPES)}</select></label>
    <label>Approach<select name="dir">${optsHtml(DIRS)}</select></label>
    <label>Event<select name="ev"><option value="VEHICLE_ARRIVED">VEHICLE_ARRIVED</option><option value="VEHICLE_CLEARED">VEHICLE_CLEARED</option></select></label>
    <label>Sequence no (blank = auto next)<input name="seq" type="number" min="1" step="1" placeholder="auto"></label>
    <label>Event ID (blank = new)<input name="eid" placeholder="reuse to test idempotency"></label>
    <div style="grid-column:1/-1" class="row"><button class="btn primary" id="tsend">Send event</button><span id="twhy" class="why"></span></div></form>
   <div class="grid">
    <form id="gform" class="card"><h2>Generate traffic</h2><div class="row"><label>Count<input name="n" type="number" min="1" max="50" value="8" style="width:90px"></label><label>Seed<input name="seed" type="number" value="42" style="width:100px"></label><button class="btn" id="ggo">Generate arrivals</button></div>
     <div class="row" style="margin-top:.6rem"><button class="btn" type="button" id="rstart">Start random traffic (seeded)</button><button class="btn" type="button" id="rstop" disabled>Stop</button><span id="rinfo" class="muted"></span></div></form>
    <div class="card"><h2>Concurrent stress test</h2><p class="muted">Fires 5 requests <em>at the same instant</em>: truck NORTH, emergency EAST, manual request, forklift WEST, controller NACK. The server serializes them; the authoritative result is shown below.</p>
     <button class="btn warn" id="stress">Run stress test</button> <span id="swhy" class="why"></span></div></div></div>
   <h2 style="margin-top:1rem">Request log</h2><div class="card tablewrap"><table><thead><tr><th>Time</th><th>Request</th><th>HTTP</th><th>Outcome</th><th>Detail</th><th>ms</th><th>Correlation id</th></tr></thead><tbody id="slog"></tbody></table></div>
   <h2 style="margin-top:1rem">Authoritative state</h2><div id="sresult" class="card"></div>`,
  mount(root) {
    $('#tform', root).addEventListener('submit', (e) => {
      e.preventDefault(); const f = new FormData(e.target);
      guarded('tsend', $('#tsend', root), async () => {
        const res = await sendTelemetry({ vehicle_id: f.get('vid'), vehicle_type: f.get('type'), direction: f.get('dir'), event_type: f.get('ev'), sequence_no: f.get('seq') ? Number(f.get('seq')) : undefined, event_id: f.get('eid') || undefined });
        logSim(`${f.get('ev') === 'VEHICLE_ARRIVED' ? 'Arrive' : 'Clear'} ${f.get('vid')} ${f.get('dir')}`, res);
        const ok = res.r.status < 300; toast(`${res.r.data?.status ?? res.r.data?.error?.code ?? res.r.status}${res.r.data?.reason ? ' - ' + res.r.data.reason : ''}`, ok ? 'success' : 'error');
        if (ok) { e.target.seq.value = ''; e.target.eid.value = ''; }
        await refresh();
      });
    });
    $('#gform', root).addEventListener('submit', (e) => {
      e.preventDefault(); const f = new FormData(e.target); const r = mulberry32(Number(f.get('seed')) || 1);
      guarded('ggo', $('#ggo', root), async () => {
        for (let i = 0; i < Number(f.get('n')); i++) {
          let type = TYPES[Math.floor(r() * 3)]; if (r() < 0.08 && can('emergency')) type = 'EMERGENCY';
          const vid = `GEN-${Date.now().toString(36)}-${i}`; const dir = DIRS[Math.floor(r() * 4)];
          const res = await sendTelemetry({ vehicle_id: vid, vehicle_type: type, direction: dir, event_type: 'VEHICLE_ARRIVED' }); logSim(`Arrive ${vid} ${dir} (${type})`, res);
        }
        await refresh();
      });
    });
    $('#rstart', root).addEventListener('click', () => {
      const seed = Number(new FormData($('#gform', root)).get('seed')) || 1; rnd = mulberry32(seed); rndN = 0;
      randTimer = setInterval(async () => {
        if (!S.sel || S.conn.api === 'down') return; rndN++;
        const queued = DIRS.flatMap((d) => (S.queues?.queues?.[d] ?? []).map((c) => ({ ...c, dir: d })));
        if (queued.length && rnd() < 0.45) { const c = queued[Math.floor(rnd() * queued.length)]; if (c.vehicle_type === 'EMERGENCY' && !can('emergency')) return; const res = await sendTelemetry({ vehicle_id: c.vehicle_id, vehicle_type: c.vehicle_type, direction: c.dir, event_type: 'VEHICLE_CLEARED', sequence_no: c.sequence_no + 1 }); logSim(`Clear ${c.vehicle_id}`, res); }
        else { const type = TYPES[Math.floor(rnd() * 3)]; const vid = `RND-${seed}-${rndN}`; const dir = DIRS[Math.floor(rnd() * 4)]; const res = await sendTelemetry({ vehicle_id: vid, vehicle_type: type, direction: dir, event_type: 'VEHICLE_ARRIVED' }); logSim(`Arrive ${vid} ${dir}`, res); }
        render();
      }, 1200);
      $('#rstart', root).disabled = true; $('#rstop', root).disabled = false; $('#rinfo', root).textContent = `running (seed ${seed})`;
    });
    $('#rstop', root).addEventListener('click', () => { stopRandom(); $('#rstart', root).disabled = false; $('#rstop', root).disabled = true; $('#rinfo', root).textContent = 'stopped'; });
    $('#stress', root).addEventListener('click', async () => {
      if (!(await confirmDialog('Run concurrent stress test?', 'This sends a controller <strong>NACK</strong> together with an emergency vehicle and a manual request. The junction will most likely enter DEGRADED / FAIL-SAFE; you can recover it on the Controller page (reconcile).', 'Run', true))) return;
      guarded('stress', $('#stress', root), async () => {
        const mk = (type, dir) => ({ vehicle_id: `ST-${uuid().slice(0, 6)}`, vehicle_type: type, direction: dir, event_type: 'VEHICLE_ARRIVED' });
        const jobs = [
          ['Truck NORTH', () => sendTelemetry(mk('TRUCK', 'NORTH'))],
          [can('emergency') ? 'Emergency EAST' : 'Forklift EAST (no emergency permission)', () => sendTelemetry(mk(can('emergency') ? 'EMERGENCY' : 'FORKLIFT', 'EAST'))],
          ['Manual request EAST_WEST', async () => { const t0 = performance.now(); const r = await api('POST', `/api/junctions/${S.sel}/commands`, { type: 'MANUAL_GREEN_REQUEST', group: 'EAST_WEST', command_id: uuid() }); return { r, body: null, ms: Math.round(performance.now() - t0) }; }],
          ['Forklift WEST', () => sendTelemetry(mk('FORKLIFT', 'WEST'))],
          ['Controller NACK', async () => { const t0 = performance.now(); const r = await api('POST', '/api/controller/ack', { junction_id: S.sel, result: 'NACK' }); return { r, body: null, ms: Math.round(performance.now() - t0) }; }],
        ];
        const results = await Promise.all(jobs.map(([, f]) => f()));
        jobs.forEach(([label], i) => logSim(label, results[i]));
        await new Promise((r) => setTimeout(r, 400)); await refresh();
        toast('Stress test finished - see authoritative state below', 'success');
      });
    });
  },
  update(root) {
    const t = can('telemetry'); $('#tsend', root).disabled = !t || S.busy.has('tsend'); $('#twhy', root).textContent = t ? '' : 'Your role (VIEWER) cannot send telemetry.';
    $('#ggo', root).disabled = !t || S.busy.has('ggo'); $('#stress', root).disabled = !t || S.busy.has('stress'); $('#swhy', root).textContent = t ? '' : 'Requires OPERATOR or above.';
    $('#slog', root).innerHTML = simLog.map((l) => `<tr><td class="mono">${fmtTime(l.at)}</td><td>${esc(l.label)}</td><td class="${l.http < 300 ? 'ok' : 'bad'}">${l.http}</td><td>${esc(l.out)}</td><td>${esc(l.reason)}</td><td>${l.ms}</td><td class="mono">${esc(short(l.corr, 13))}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">Nothing sent yet.</td></tr>';
    const st = S.st; const q = S.queues;
    $('#sresult', root).innerHTML = st ? `<div class="row">${modeChip(st.mode)} <span class="mono">${esc(st.phase.stage)} ${esc(st.phase.group ?? '')}</span> <span>Queues N/S/E/W: <strong class="mono">${DIRS.map((d) => q?.counts?.[d] ?? 0).join(' / ')}</strong></span> ${st.degraded.active ? `<span class="warnc">degraded: ${esc(st.degraded.reason)}</span>` : ''}</div><div class="row" style="margin-top:.4rem">${DIRS.map((d) => `<span>${d}: ${sig(st.desired_state[d])} / ${sig(st.actual_known ? st.actual_state[d] : null)}</span>`).join('')}</div><p class="muted">desired / actual per approach</p>` : '<span class="muted">No junction selected.</span>';
  },
};

// ================================================================ OPERATOR CONTROL
let lastCmd = null;
async function sendCommand(body, label) {
  const r = await api('POST', `/api/junctions/${S.sel}/commands`, { ...body, command_id: uuid() });
  lastCmd = { label, status: r.status, at: new Date().toISOString(), data: r.data };
  toast(r.ok ? `${label}: ${r.data.message ?? r.data.status}` : `${label} rejected: ${r.data?.message ?? r.data?.error?.message ?? r.status}`, r.ok ? 'success' : 'error');
  await refresh();
}
views.operator = {
  skeleton: () => `<h1>Operator control</h1><p class="muted">Commands are <strong>intents</strong>. An accepted request is not an executed one: signals still pass YELLOW &rarr; ALL-RED &rarr; GREEN and change only after the controller confirms.</p>
   <div class="grid cols-2"><div class="card"><h2>Manual override</h2><div id="opstate" class="muted"></div>
     <div class="row" style="margin:.7rem 0"><button class="btn" id="m-ns">Request NORTH-SOUTH green</button><button class="btn" id="m-ew">Request EAST-WEST green</button><button class="btn" id="m-auto">Return to automatic</button></div><p id="opwhy" class="why"></p>
     <div id="lastcmd"></div></div>
    <div class="card"><h2>Emergency</h2><div class="row"><label>Approach<select id="e-dir">${optsHtml(DIRS)}</select></label><label>Vehicle ID<input id="e-vid" value="AMBULANCE-1"></label><button class="btn danger" id="e-go">Trigger emergency arrival</button></div><p id="ewhy" class="why"></p><div id="elist" style="margin-top:.6rem"></div></div></div>
   <div class="card" style="margin-top:1rem"><h2>Controller recovery</h2><button class="btn" id="o-rec">Reconcile controller</button> <span class="muted">Re-sends the desired state and waits for a controller ACK; clears DEGRADED once the controller confirms ALL-RED.</span><p id="rwhy" class="why"></p></div>`,
  mount(root) {
    const manual = (group) => async () => {
      if (!(await confirmDialog('Request manual green?', `Request <strong>${group}</strong> green. The junction will still run the full YELLOW / ALL-RED clearance first. This replaces any previous manual request and expires automatically.`, 'Request'))) return;
      guarded('man', null, () => sendCommand({ type: 'MANUAL_GREEN_REQUEST', group }, `Manual ${group}`));
    };
    $('#m-ns', root).addEventListener('click', manual('NORTH_SOUTH')); $('#m-ew', root).addEventListener('click', manual('EAST_WEST'));
    $('#m-auto', root).addEventListener('click', async () => { if (await confirmDialog('Return to automatic?', 'Clears the manual override; the scheduler takes over through a safe transition.', 'Return')) guarded('auto', null, () => sendCommand({ type: 'RETURN_TO_AUTOMATIC' }, 'Return to automatic')); });
    $('#o-rec', root).addEventListener('click', () => guarded('rec', null, () => sendCommand({ type: 'RECONCILE_CONTROLLER' }, 'Reconcile controller')));
    $('#e-go', root).addEventListener('click', async () => {
      const dir = $('#e-dir', root).value; const vid = $('#e-vid', root).value.trim() || 'AMBULANCE-1';
      if (!(await confirmDialog('Trigger emergency?', `Simulates an emergency vehicle arriving from <strong>${dir}</strong>. The junction will preempt (via YELLOW / ALL-RED).`, 'Trigger', true))) return;
      guarded('em', null, async () => { const res = await sendTelemetry({ vehicle_id: vid, vehicle_type: 'EMERGENCY', direction: dir, event_type: 'VEHICLE_ARRIVED' }); logSim(`Emergency ${vid} ${dir}`, res); toast(res.r.ok ? 'Emergency registered' : errText(res.r), res.r.ok ? 'success' : 'error'); await refresh(); });
    });
    $('#elist', root).addEventListener('click', (e) => {
      const b = e.target.closest('[data-clear]'); if (!b) return;
      guarded('clr' + b.dataset.clear, b, async () => { const res = await sendTelemetry({ vehicle_id: b.dataset.clear, vehicle_type: 'EMERGENCY', direction: b.dataset.dir, event_type: 'VEHICLE_CLEARED', sequence_no: Number(b.dataset.seq) + 1 }); logSim(`Clear emergency ${b.dataset.clear}`, res); toast(res.r.ok ? 'Emergency vehicle cleared' : errText(res.r), res.r.ok ? 'success' : 'error'); await refresh(); });
    });
  },
  update(root) {
    const st = S.st; if (!st) return;
    const offline = S.conn.api === 'down'; const busy = (k) => S.busy.has(k);
    let why = '';
    if (!can('manual')) why = 'Your role cannot issue manual commands.'; else if (st.mode === 'DEGRADED') why = 'Disabled: junction is DEGRADED - reconcile the controller first.'; else if (st.mode === 'EMERGENCY') why = 'Manual requests are rejected while an emergency vehicle is being served.'; else if (offline) why = 'Backend unreachable.';
    $('#m-ns', root).disabled = $('#m-ew', root).disabled = !!why || busy('man');
    $('#m-auto', root).disabled = !can('auto') || st.mode === 'DEGRADED' || offline || busy('auto');
    $('#opwhy', root).textContent = why;
    $('#opstate', root).innerHTML = `${modeChip(st.mode)} ${st.manual ? `manual: <strong>${esc(st.manual.group)}</strong>, expires in <span data-countdown="${esc(st.manual.expires_at)}"></span>` : 'no manual override active'}`;
    $('#lastcmd', root).innerHTML = lastCmd ? `<h3>Last command</h3><div class="${lastCmd.status < 300 ? 'ok' : 'bad'}"><strong>${esc(lastCmd.label)}</strong> - HTTP ${lastCmd.status} ${esc(lastCmd.data?.status ?? lastCmd.data?.error?.code ?? '')}<br><span class="muted">${esc(lastCmd.data?.code ?? '')} ${esc(lastCmd.data?.message ?? lastCmd.data?.error?.message ?? '')}</span></div>` : '';
    const em = DIRS.flatMap((d) => (S.queues?.queues?.[d] ?? []).filter((c) => c.vehicle_type === 'EMERGENCY').map((c) => ({ ...c, dir: d })));
    $('#e-go', root).disabled = !can('emergency') || offline || busy('em'); $('#ewhy', root).textContent = can('emergency') ? '' : 'Emergency actions require SUPERVISOR or ADMIN.';
    $('#elist', root).innerHTML = em.length ? `<h3>Active emergencies</h3>` + em.map((c) => `<div class="row"><span class="bad">&#9888; ${esc(c.vehicle_id)} (${c.dir})</span><button class="btn small" data-clear="${esc(c.vehicle_id)}" data-dir="${c.dir}" data-seq="${c.sequence_no}" ${can('emergency') ? '' : 'disabled'}>Mark cleared</button></div>`).join('') : '<span class="muted">No active emergencies.</span>';
    $('#o-rec', root).disabled = !can('reconcile') || offline || st.controller.status === 'OFFLINE' || busy('rec');
    $('#rwhy', root).textContent = !can('reconcile') ? 'Requires SUPERVISOR or ADMIN.' : st.controller.status === 'OFFLINE' ? 'Controller is OFFLINE - bring it ONLINE first.' : '';
  },
};

// ================================================================ CONTROLLER
const CMD_CLS = { ACKNOWLEDGED: 'ok', NACKED: 'bad', TIMED_OUT: 'bad', OFFLINE: 'bad', UNKNOWN: 'warnc', SUPERSEDED: 'muted', PENDING: 'warnc', SENT: 'warnc' };
async function ctlAct(result, extra = {}) {
  const r = await api('POST', '/api/controller/ack', { junction_id: S.sel, result, ...extra });
  const ok = r.ok; toast(`${result}: ${ok ? (r.data.scheduled ? 'scheduled' : r.data.code) : `rejected - ${r.data?.code ?? r.data?.error?.message ?? r.status}`}`, ok ? 'success' : 'error');
  await refresh();
}
views.controller = {
  skeleton: () => `<h1>Controller simulator</h1><p class="muted">The simulated PLC is the only source of <em>actual</em> signal state. Use these controls to inject ACK, NACK, offline, delayed and diverging replies.</p>
   <div id="cstatus" class="grid cols-2"></div>
   <div class="card" style="margin-top:1rem"><h2>Inject controller behaviour</h2>
    <div class="row"><label>Target command<select id="c-cmd"></select></label><label>Delay (ms)<input id="c-delay" type="number" min="0" value="1500" style="width:100px"></label>
     <button class="btn primary" data-act="ACK">ACK</button><button class="btn" data-act="NACK">NACK</button><button class="btn" data-act="DELAYED">Delayed ACK</button><button class="btn" data-act="DIVERGE">ACK with diverging state</button>
     <button class="btn danger" data-act="OFFLINE">Go OFFLINE</button><button class="btn" data-act="ONLINE">Come ONLINE</button></div><p id="cwhy" class="why"></p></div>
   <h2 style="margin-top:1rem">Commands</h2><div class="card tablewrap"><table><thead><tr><th>#</th><th>Kind</th><th>Stage</th><th>Status</th><th>Issued</th><th>Deadline</th><th>Detail</th><th>Command id</th></tr></thead><tbody id="ccmds"></tbody></table></div>
   <h2 style="margin-top:1rem">ACK log</h2><div class="card tablewrap"><table><thead><tr><th>Time</th><th>Result</th><th>Source</th><th>Accepted</th><th>Reason</th><th>Command</th></tr></thead><tbody id="cacks"></tbody></table></div>`,
  mount(root) {
    root.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-act]'); if (!b) return; const act = b.dataset.act; const cmd = $('#c-cmd', root).value || undefined; const delay = Number($('#c-delay', root).value) || 0;
      if (act === 'OFFLINE' && !(await confirmDialog('Take controller offline?', 'The junction will enter DEGRADED/FAIL-SAFE: it clears to ALL-RED (through YELLOW) and holds until the controller returns and is reconciled.', 'Go offline', true))) return;
      guarded('ctl' + act, b, () => {
        if (act === 'ACK') return ctlAct('ACK', { command_id: cmd });
        if (act === 'NACK') return ctlAct('NACK', { command_id: cmd });
        if (act === 'DELAYED') return ctlAct('ACK', { command_id: cmd, delay_ms: delay });
        if (act === 'DIVERGE') return ctlAct('ACK', { command_id: cmd, reported_signals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' } });
        return ctlAct(act);
      });
    });
  },
  update(root) {
    const c = S.ctl; const st = S.st; if (!c || !st) return;
    $('#cstatus', root).innerHTML = `<div class="card"><h2>Status</h2><dl class="kv"><dt>Connection</dt><dd class="${c.status === 'ONLINE' ? 'ok' : 'bad'}">${esc(c.status)}</dd><dt>Behaviour</dt><dd>${esc(c.behavior)} (ack delay ${c.ack_delay_ms} ms)</dd><dt>ACK timeout</dt><dd>${c.ack_timeout_ms} ms</dd><dt>Last accepted ACK</dt><dd>${S.lastHeartbeat ? fmtTime(S.lastHeartbeat) : '-'}</dd><dt>Pending commands</dt><dd>${c.pending_commands.length}</dd><dt>Scheduled simulator work</dt><dd>${c.scheduled_work.length}</dd></dl>
      ${!c.actual_known ? '<p class="warnc">&#9888; Actual state is UNKNOWN - no confirmation yet.</p>' : ''}${c.diverged ? '<p class="bad">&#9888; Actual state DIVERGES from desired.</p>' : ''}</div>
      <div class="card"><h2>Desired vs actual</h2><table><thead><tr><th>Approach</th><th>Desired</th><th>Actual</th></tr></thead><tbody>${DIRS.map((d) => `<tr><td>${d}</td><td>${sig(c.desired_state[d])}</td><td>${sig(c.actual_known ? c.actual_state[d] : null)}</td></tr>`).join('')}</tbody></table></div>`;
    const sel = $('#c-cmd', root); const cur = sel.value;
    sel.innerHTML = `<option value="">latest pending</option>` + c.commands.slice(0, 12).map((x) => `<option value="${esc(x.command_id)}">#${x.cmd_seq} ${esc(x.stage)} ${esc(x.status)}${x.is_latest ? ' (latest)' : ''}</option>`).join(''); sel.value = cur;
    const can2 = can('controller'); for (const b of root.querySelectorAll('[data-act]')) b.disabled = !can2 || S.busy.has('ctl' + b.dataset.act); $('#cwhy', root).textContent = can2 ? '' : 'Requires OPERATOR or above.';
    $('#ccmds', root).innerHTML = c.commands.map((x) => `<tr><td>${x.cmd_seq}${x.is_latest ? ' <span class="tag">latest</span>' : ''}</td><td>${esc(x.kind)}</td><td>${esc(x.stage)}</td><td class="${CMD_CLS[x.status]}">${esc(x.status)}</td><td class="mono">${fmtTime(x.issued_at)}</td><td class="mono">${x.status === 'PENDING' || x.status === 'SENT' ? `<span data-countdown="${esc(x.deadline_at)}"></span>` : fmtTime(x.deadline_at)}</td><td>${esc(x.detail ?? '')}</td><td class="mono">${esc(short(x.command_id))}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No commands.</td></tr>';
    $('#cacks', root).innerHTML = c.acks.map((a) => `<tr><td class="mono">${fmtTime(a.received_at)}</td><td>${esc(a.result)}</td><td>${esc(a.source)}</td><td class="${a.accepted ? 'ok' : 'bad'}">${a.accepted ? 'accepted' : 'rejected'}</td><td>${esc(a.reason ?? '')}</td><td class="mono">${esc(short(a.command_id))}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No acknowledgements yet.</td></tr>';
  },
};

// ================================================================ AUDIT & HISTORY
const AUD = { items: [], total: 0, offset: 0, limit: 25, filters: {}, selected: null, error: '' };
const AUDIT_TYPES = ['TELEMETRY_ARRIVED', 'TELEMETRY_CLEARED', 'STAGE_CHANGED', 'TARGET_CHANGED', 'MODE_CHANGED', 'COMMAND_ISSUED', 'COMMAND_SENT', 'COMMAND_ACCEPTED', 'COMMAND_REJECTED', 'COMMAND_TIMEOUT', 'COMMAND_OFFLINE', 'CONTROLLER_ACK', 'CONTROLLER_OFFLINE', 'CONTROLLER_ONLINE', 'MANUAL_EXPIRED', 'RECOVERY_STARTED', 'RECOVERED', 'CONFIG_UPDATED', 'JUNCTION_CREATED'];
views.audit = {
  skeleton: () => `<h1>Audit &amp; history</h1><p class="muted">Append-only trail. The database rejects updates and deletes.</p>
   <form id="afilter" class="card grid cols-4"><label>Search<input name="q" placeholder="event id, actor, reason..."></label><label>Type<select name="type"><option value="">any</option>${optsHtml(AUDIT_TYPES)}</select></label>
    <label>Direction<select name="direction"><option value="">any</option>${optsHtml(DIRS)}</select></label><label>Mode<select name="mode"><option value="">any</option>${optsHtml(['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'])}</select></label>
    <label>Outcome<input name="outcome" placeholder="ACCEPTED, STALE, REJECTED..."></label><label>Actor<input name="actor"></label><label>From<input name="from" type="datetime-local"></label><label>To<input name="to" type="datetime-local"></label>
    <div style="grid-column:1/-1" class="row"><button class="btn primary">Apply filters</button><button class="btn" type="button" id="areset">Reset</button><span id="aerr" class="error"></span></div></form>
   <div class="card tablewrap" style="margin-top:1rem"><table><thead><tr><th>Timestamp</th><th>Event ID</th><th>Type</th><th>Actor</th><th>Dir</th><th>Mode</th><th>Outcome</th><th>Reason</th></tr></thead><tbody id="arows"></tbody></table></div>
   <div class="row spread" style="margin-top:.6rem"><span id="apage" class="muted"></span><span><button class="btn small" id="aprev">&larr; Newer</button> <button class="btn small" id="anext">Older &rarr;</button></span></div>`,
  async load() {
    if (!S.sel) return; const p = new URLSearchParams({ limit: AUD.limit, offset: AUD.offset });
    for (const [k, v] of Object.entries(AUD.filters)) if (v) p.set(k, k === 'from' || k === 'to' ? new Date(v).toISOString() : v);
    const r = await api('GET', `/api/junctions/${S.sel}/history?${p}`);
    if (r.ok) { AUD.items = r.data.items; AUD.total = r.data.total; AUD.error = ''; } else AUD.error = errText(r);
  },
  mount(root) {
    $('#afilter', root).addEventListener('submit', async (e) => { e.preventDefault(); AUD.filters = Object.fromEntries(new FormData(e.target)); AUD.offset = 0; await views.audit.load(); render(); });
    $('#areset', root).addEventListener('click', async () => { $('#afilter', root).reset(); AUD.filters = {}; AUD.offset = 0; await views.audit.load(); render(); });
    $('#aprev', root).addEventListener('click', async () => { AUD.offset = Math.max(0, AUD.offset - AUD.limit); await views.audit.load(); render(); });
    $('#anext', root).addEventListener('click', async () => { if (AUD.offset + AUD.limit < AUD.total) { AUD.offset += AUD.limit; await views.audit.load(); render(); } });
    $('#arows', root).addEventListener('click', (e) => { const tr = e.target.closest('[data-i]'); if (tr) openDrawer(AUD.items[Number(tr.dataset.i)]); });
    $('#arows', root).addEventListener('keydown', (e) => { if (e.key === 'Enter') { const tr = e.target.closest('[data-i]'); if (tr) openDrawer(AUD.items[Number(tr.dataset.i)]); } });
    views.audit.load().then(render);
  },
  update(root) {
    $('#aerr', root).textContent = AUD.error;
    $('#arows', root).innerHTML = AUD.items.map((a, i) => `<tr class="click" tabindex="0" data-i="${i}"><td class="mono">${fmtDT(a.timestamp)}</td><td class="mono">${esc(short(a.event_id))}</td><td class="mono">${esc(a.type)}</td><td>${esc(a.actor)}</td><td>${esc(a.direction ?? '')}</td><td>${a.mode ? modeChip(a.mode) : ''}</td><td>${esc(a.outcome)}</td><td>${esc(a.reason ?? '')}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No matching events.</td></tr>';
    $('#apage', root).textContent = AUD.total ? `${AUD.offset + 1}-${Math.min(AUD.offset + AUD.limit, AUD.total)} of ${AUD.total}` : '0 results';
    $('#aprev', root).disabled = AUD.offset === 0; $('#anext', root).disabled = AUD.offset + AUD.limit >= AUD.total;
  },
};
function openDrawer(a) {
  if (!a) return; const d = $('#drawer'); d.hidden = false;
  d.innerHTML = `<div class="row spread"><h2>${esc(a.type)}</h2><button class="btn small" id="dclose" autofocus>Close</button></div>
   <dl class="kv"><dt>Timestamp</dt><dd>${fmtDT(a.timestamp)}</dd><dt>Event id</dt><dd>${esc(a.event_id)}</dd><dt>Correlation id</dt><dd>${esc(a.correlation_id ?? '-')}</dd><dt>Command id</dt><dd>${esc(a.command_id ?? '-')}</dd><dt>Actor</dt><dd>${esc(a.actor)}</dd><dt>Mode</dt><dd>${esc(a.mode ?? '-')}</dd><dt>Direction</dt><dd>${esc(a.direction ?? '-')}</dd><dt>Outcome</dt><dd>${esc(a.outcome)}</dd></dl>
   <h3>Reason</h3><p>${esc(a.reason ?? '-')}</p><h3>Before</h3><pre class="json">${esc(JSON.stringify(a.before, null, 2))}</pre><h3>After</h3><pre class="json">${esc(JSON.stringify(a.after, null, 2))}</pre>`;
  $('#dclose').addEventListener('click', () => { d.hidden = true; });
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#drawer').hidden = true; });

// ================================================================ SETTINGS
views.settings = {
  skeleton: () => `<h1>Settings &amp; diagnostics</h1><div class="grid cols-2"><div class="card"><h2>Session</h2><dl class="kv" id="sess"></dl></div><div class="card"><h2>Connectivity</h2><dl class="kv" id="sconn"></dl></div></div>
   <div class="card" style="margin-top:1rem"><h2>Role permissions (enforced by the backend; this table is informational)</h2><div class="tablewrap"><table id="smatrix"></table></div></div>
   <div class="card" style="margin-top:1rem"><h2>About</h2><p>Simulation / assessment prototype. It is <strong>not</strong> a certified industrial traffic controller and must not be used to control real signals. API docs: <a href="/api/docs" target="_blank" rel="noopener">/api/docs</a>.</p></div>`,
  update(root) {
    $('#sess', root).innerHTML = `<dt>User</dt><dd>${esc(S.user.username)}</dd><dt>Role</dt><dd>${esc(S.user.role)}</dd><dt>Selected junction</dt><dd>${esc(S.sel ?? '-')}</dd>`;
    $('#sconn', root).innerHTML = `<dt>API</dt><dd>${S.conn.api}</dd><dt>Realtime</dt><dd>${S.conn.sse === 'up' ? 'SSE live' : 'polling fallback'}</dd><dt>Server clock skew</dt><dd>${S.skew} ms</dd>`;
    const perms = ['read', 'telemetry', 'emergency', 'manual', 'auto', 'reconcile', 'controller', 'create', 'configure'];
    $('#smatrix', root).innerHTML = `<thead><tr><th>Role</th>${perms.map((p) => `<th>${p}</th>`).join('')}</tr></thead><tbody>${Object.entries(ROLE_CAN).map(([r, ps]) => `<tr><td>${r}${r === S.user.role ? ' (you)' : ''}</td>${perms.map((p) => `<td>${ps.includes(p) ? '&#10003;' : '&ndash;'}</td>`).join('')}</tr>`).join('')}</tbody>`;
  },
};

// ================================================================ startup
if (S.token && S.user) boot(); else showLogin();
