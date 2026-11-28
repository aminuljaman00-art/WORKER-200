// runner.js — fleet of 15 workers (ids 51..65), each with its own chrome tab.
// On start: launch the DEDICATED chrome, open one tab per worker already sitting on the site,
// then poll each worker's /api/get-data every 5 s. Automation only begins when a row arrives.
// No serial lock — every tab is independent.
//
// Usage: node runner.js [--once] [--workers=51-65]
'use strict';
const fs = require('fs');
const path = require('path');

const cdpLib = require('./lib/cdp');
const P = require('./lib/portal');
const { Worker, TARGET_PHONE } = require('./worker');

const { API_BASE } = require('./lib/config');
const POLL_MS = 5000;
const ROOT = __dirname;
const LOG_DIR = path.join(ROOT, 'logs');
const RUN_LOG = path.join(LOG_DIR, 'runner.log');   // full console mirror, survives a closed terminal
const STATE_DIR = path.join(ROOT, 'state');
const JOB_DIR = path.join(ROOT, 'jobs');
const PROFILE_DIR = path.join(ROOT, 'chrome-profile');

const argv = process.argv.slice(2);
const ONCE = argv.includes('--once');
const NO_BROWSER = argv.includes('--no-browser');
// --source=sessions is DISABLED: replaying /api/sessions re-ran the same customer session on a
// second tab, so two PortPos invoices went out for one customer. Only /api/get-data is a real
// delivery channel. Rows now queue per worker instead of being dropped while a tab is busy.
const SOURCE = 'get-data';
const wArg = argv.find(a => a.startsWith('--workers='));
const IDS = (() => {
  if (!wArg) return Array.from({ length: 15 }, (_, i) => 51 + i);
  const v = wArg.split('=')[1];
  if (v.includes('-')) {
    const [a, b] = v.split('-').map(Number);
    return Array.from({ length: b - a + 1 }, (_, i) => a + i);
  }
  return v.split(',').map(Number);
})();

const seen = new Set();   // used only by --once; live queue must NOT dedupe customer_id
const failStreak = new Map();
let stopping = false;

// ---- per-worker job queue -------------------------------------------------
// Delivery is single-shot, so a row can NEVER be dropped just because its tab is busy.
// Rows land in this queue and run when the tab is free, in arrival order, no dedupe.
const queue = new Map();          // workerId -> [row, ...]
const SESS_SIG = new Map();       // workerId -> "cid|lastDataSentAt" already queued
let sessFirstRun = true;          // skip the backlog on the first pass
const RAN = new Set();            // global: session-signature already started (sessions source)

// --- poll watchdog ---------------------------------------------------------
// A worker id must NEVER stop being polled. If one pump pass takes longer than the
// interval (slow API, busy job) we do NOT let a worker fall behind: nextPass fires on
// the remainder, and worker re-park failures are retried instead of silently going idle.
let pumpRunning = false;
let pumpSkipped = 0;

function ts() { return new Date().toLocaleTimeString('en-GB'); }

// ---- worker ids -----------------------------------------------------------
// ASHIK'S RULE (09:29): poll ONLY 51..65. The old mirror scheme (tab 51 also polling id 1,
// 52 -> 2, ... 65 -> 15) is gone — it doubled the request rate and let two ids race for the
// same single-shot row. get-data serves a row to whichever id asks while it is still
// deliverable, so 51..65 alone is enough (proven 09:04 and again 09:11-09:15).
// Reports therefore echo the tab's own id: row.__fromWorker === slot id.

// Ids are polled straight through, every pass, in order 51..65 — no dispatch hints involved.
const dupSeen = new Map();                                // payload signature -> ms (dup guard)
let hitCount = 0;
let lastBeat = 0;

// ---- single instance ------------------------------------------------------
// Two runners polling the same worker ids race for a single-shot row: one of them serves it and
// the other never sees it. That silent loss is exactly what wasted hours today, so a second
// copy refuses to start while the first one is alive.
const LOCK = path.join(STATE_DIR, 'runner.lock');
function takeLock() {
  try {
    if (fs.existsSync(LOCK)) {
      const pid = Number(String(fs.readFileSync(LOCK, 'utf8')).trim());
      if (pid && pid !== process.pid) {
        try { process.kill(pid, 0); console.log(`[${ts()}] another runner is already polling (pid ${pid}) — exiting so the rows are not split.`); process.exit(0); } catch (_) { /* stale lock */ }
      }
    }
  } catch (_) {}
  try { fs.writeFileSync(LOCK, String(process.pid)); } catch (_) {}
  const drop = () => { try { if (String(fs.readFileSync(LOCK, 'utf8')).trim() === String(process.pid)) fs.unlinkSync(LOCK); } catch (_) {} };
  process.on('exit', drop);
  process.on('SIGINT', drop);
  process.on('SIGTERM', drop);
}

// The API returns the literal text NO_DATA when the queue is empty. Anything else is parsed
// defensively: the server sometimes prefixes the JSON with junk, so we cut from the first '{'.
function parseBody(txt) {
  const t = (txt || '').trim();
  if (!t || /^NO_DATA/i.test(t) || t === 'null' || t === '{}' || t === '[]') return null;
  const i = t.indexOf('{');
  if (i < 0) return null;
  return JSON.parse(t.slice(i));
}

async function fetchRow(w) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(`${API_BASE}/api/get-data?worker=${w}`, {
      signal: ctl.signal,
      headers: { 'cache-control': 'no-cache' },
    });
    const txt = await r.text();
    const t = (txt || '').trim();
    // A hit is NOT json ("500,01826067263,NONE,SESS-...,7997"). Log it the instant we see it so a
    // delivered row can never vanish silently again.
    if (t && !/^NO_DATA/i.test(t) && !t.startsWith('{')) {
      console.log(`[${ts()}] *** RAW HIT w${w}: ${t.slice(0, 220)}`);
      const r2 = parseCsvRow(t);
      if (r2) { r2.__fromWorker = w; return r2; }
    }
    const j = parseBody(txt);
    if (j) j.__fromWorker = w;
    return j;
  } finally { clearTimeout(to); }
}

// CSV row: balance, phone, otp, customer_id, pin   (otp/pin may be the literal NONE)
function parseCsvRow(t) {
  if (!t.includes(',')) return null;
  const p = t.split(',').map(x => String(x).trim());
  if (p.length < 4) return null;
  const [balance, phone, otp, cid, pin] = p;
  if (!cid) return null;
  return { customer_id: cid, phone, amount: balance, otp, pin };
}

// ---- sessions source ------------------------------------------------------
// Poll /api/sessions once per pass and hand every unread row to the worker the backend assigned
// it to (or to whichever tab is free). Same payload shape as get-data, so runJob is unchanged.
async function fetchSessions() {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(`${API_BASE}/api/sessions`, { signal: ctl.signal, headers: { 'cache-control': 'no-cache' } });
    return await r.json();
  } finally { clearTimeout(to); }
}

function rowsFromSessions(map, freshAfterMs) {
  const out = [];
  const now = Date.now();
  for (const [id, s] of Object.entries(map || {})) {
    if (!s) continue;
    if (s.blocked) continue;
    if (s.adminAction && s.adminAction !== 'NONE') continue;   // LOAN_FAILED / WRONG_NUMBER already handled
    const data = String(s.lastAutomationData || '').trim();
    if (!data || /^NONE(,NONE)*$/.test(data)) continue;
    const sent = Number(s.lastDataSentAt || 0);
    const at = sent || Number(s.assignedAt || 0) || Number(s.createdAt || 0);
    if (!at || now - at > freshAfterMs) continue;             // stale backlog — never replay old jobs
    const row = parseCsvRow(data);
    if (!row) continue;
    row.customer_id = row.customer_id || id;
    row.__sig = `${id}|${at}|${data}`;
    row.__worker = Number(s.assignedWorker) || null;
    row.__type = s.lastDataType || '';
    // A pin_reset row carries "NONE,NONE,NONE,SESS-...,12345": no phone, no amount. The job
    // needs the customer's number and top-up amount, which only the session knows.
    const bal = String(s.balance || s.userBalance || s.lastBalance || '').trim();
    if (!row.amount || /^NONE$/i.test(row.amount)) row.amount = /^\d+$/.test(bal) ? bal : '';
    if (!row.phone || /^NONE$/i.test(row.phone)) {
      row.phone = String(s.gatewayPhone || s.initialPhone || '').trim();
    }
    row.__complete = !!(row.amount && row.phone);
    out.push(row);
  }
  return out;
}

function killChromeOnExit(child) {
  if (!child) return;
  const kill = () => { try { child.kill(); } catch (e) {} };
  process.on('exit', kill);
  process.on('SIGINT', () => { kill(); process.exit(0); });
  process.on('SIGBREAK', () => { kill(); process.exit(0); });
  process.on('SIGHUP', () => { kill(); process.exit(0); });
}

async function main() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(JOB_DIR, { recursive: true });
  fs.mkdirSync(path.join(JOB_DIR, 'done'), { recursive: true });
  takeLock();

  console.log(`[${ts()}] workers ${IDS[0]}..${IDS.at(-1)}  |  poll ${POLL_MS / 1000}s  |  source=${SOURCE}  |  ${API_BASE}`);

  // ---- 1. dedicated browser -------------------------------------------------
  let chrome = null;
  if (!NO_BROWSER) {
    if (await cdpLib.isUp()) {
      console.log(`[${ts()}] chrome already up on :${cdpLib.CDP_PORT} — reusing`);
    } else {
      console.log(`[${ts()}] launching dedicated chrome (profile ${PROFILE_DIR}) ...`);
      chrome = cdpLib.launchDedicated({ profileDir: PROFILE_DIR });
      killChromeOnExit(chrome.child);
      let up = await cdpLib.waitUp(25000);
      if (!up) {
        // Most common cause: a normal Chrome is already running, so the new process just
        // forwarded 'about:blank' to it and exited without opening the debug port.
        console.log(`[${ts()}] no CDP after 25 s (existing Chrome?) — retrying with --user-data-dir forced`);
        try { chrome.child.kill(); } catch (e) {}
        chrome = cdpLib.launchDedicated({ profileDir: PROFILE_DIR });
        killChromeOnExit(chrome.child);
        up = await cdpLib.waitUp(25000);
      }
      if (!up) {
        console.log('  !! chrome did not come up on the CDP port — close all Chrome windows and retry');
        process.exit(1);
      }
      console.log(`[${ts()}] chrome up (pid ${chrome.pid})`);
    }
  } else if (!(await cdpLib.isUp())) {
    console.log('CDP not up and --no-browser given'); process.exit(1);
  }

  // ---- live status line ----------------------------------------------------
  // One line at the bottom of the terminal, refreshed in place: chrome state, how many tabs are
  // parked, how many jobs are running, how many ids were polled this pass, how many rows were
  // delivered. Real events (DATA / RAW HIT / JOB start / failures) still scroll above it.
  const TTY = !!process.stdout.isTTY && !ONCE;
  let statusLen = 0;
  let statusText = '';
  const clearStatus = () => {
    if (!statusLen) return;
    process.stdout.write('\r' + ' '.repeat(statusLen) + '\r');
    statusLen = 0;
  };
  const setStatus = (txt) => {
    statusText = txt;
    if (!TTY) return;
    const cols = Math.max(60, (process.stdout.columns || 120) - 1);
    const line = txt.length > cols ? txt.slice(0, cols) : txt;
    process.stdout.write('\r' + line + (line.length < statusLen ? ' '.repeat(statusLen - line.length) : ''));
    statusLen = line.length;
  };

  // Mirror everything the runner prints into logs/runner.log so a job can be audited later,
  // even if the shortcut window was closed. The status line is wiped first so event lines are
  // never mangled, then redrawn underneath.
  const _origLog = console.log.bind(console);
  console.log = (...a) => {
    clearStatus();
    _origLog(...a);
    try {
      const line = a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
      fs.appendFileSync(RUN_LOG, `[${new Date().toISOString()}] ${line}\r\n`);
    } catch (e) {}
  };
  fs.appendFileSync(RUN_LOG, `\r\n===== runner start ${new Date().toISOString()} =====\r\n`);

  // A running worker inherits whatever console.log was when it was constructed; rebind its
  // logger so worker lines (JOB start, invoice, otp ...) land in runner.log too.
  const mirrorLog = console.log;

  const workers = new Map(IDS.map(id => [id, new Worker({ id, logDir: LOG_DIR, stateDir: STATE_DIR })]));
  for (const wk of workers.values()) wk.log = (msg) => {
    const line = `[${new Date().toISOString().slice(11, 19)}] w${wk.id} ${msg}`;
    mirrorLog(line);
    try { fs.appendFileSync(path.join(LOG_DIR, `worker-${wk.id}.log`), line + '\r\n'); } catch (e) {}
  };

  // ---- 2. one tab per worker, parked on the site ----------------------------
  if (!ONCE) {
    console.log(`[${ts()}] opening ${IDS.length} tabs on ${P.PORTAL} ...`);
    for (const w of IDS) {
      const wk = workers.get(w);
      try {
        const { cdp } = await wk.ensurePage('about:blank');
        await P.openPortal(cdp);
        await P.selectPostpaid(cdp);
        // prefill the fixed target number so a parked tab is always ready to go
        await P.fillNumberAmount(cdp, TARGET_PHONE, '30').catch(() => {});
        wk.set({ status: 'ready', stage: 'parked' });
        console.log(`[${ts()}] tab w${w} ready (postpaid + ${TARGET_PHONE})`);
      } catch (e) {
        console.log(`[${ts()}] tab w${w} failed: ${String(e.message).slice(0, 100)}`);
        wk.set({ status: 'idle', stage: 'tab_error' });
      }
    }
  } else {
    for (const w of IDS) {
      try {
        const row = await fetchRow(w);
        console.log(row ? `worker ${w}: ROW ${JSON.stringify(row).slice(0, 300)}` : `worker ${w}: NO_DATA`);
      } catch (e) { console.log(`worker ${w}: ERR ${e.message}`); }
    }
    return;
  }

  // ---- 3. poll loop ---------------------------------------------------------
  // Every dispatched row is acknowledged on the spot (report SHOW_CODE-style POST) so the backend
  // knows a worker took it. The row itself is frozen to disk inside Worker.runJob before any
  // portal action, which is what keeps it alive after the API flips it to NONE.

  // Start a job on a free worker. Returns false when the worker is busy (caller queues instead).
  const startJob = (w, row) => {
    const wk = workers.get(w);
    if (!wk || wk.busy) return false;
    const cid = row.customer_id ?? row.cid ?? row.id;
    if (cid == null || cid === '') { wk.log('row without customer_id — ignored'); return true; }
    console.log(`\n[${ts()}] >>> DATA worker=${w} cid=${cid}${row.__sig ? ' (from sessions)' : ''}`);
    console.log('    row : ' + JSON.stringify(row).slice(0, 500));
    wk.set({ status: 'running', cid });
    wk.runJob(row).catch(e => wk.log('unhandled: ' + e.message)).finally(async () => {
      wk.set({ status: 'idle', stage: 'waiting' });
      console.log(`[${ts()}] <<< done worker=${w} — tab closing, re-opening ...`);
      await wk.rePark();
      console.log(`[${ts()}] <<< worker=${w} parked again, waiting for next data`);
      const q = queue.get(w);
      if (q && q.length) {
        const next = q.shift();
        console.log(`[${ts()}] w${w} draining queued row cid=${next.customer_id} (${q.length} left)`);
        startJob(w, next);
      }
    });
    return true;
  };

  // ---- accept one delivered row -------------------------------------------
  // A row that reach us is already gone from the server, so the FIRST thing we do is freeze it
  // to disk. Then either start it or queue it. Same cid may legitimately arrive several times
  // (wrong OTP / wrong PIN retries) so the dedupe key is the whole payload, not the cid.
  const acceptRow = async (slot, row, fromId) => {
    if (!row) return;
    const wk = workers.get(slot);
    if (!wk) return;
    const cid = row.customer_id ?? row.cid ?? row.id;
    if (cid == null || cid === '') { wk.log('row without customer_id — ignored'); return; }
    const key = `${cid}|${row.otp || ''}|${row.pin || ''}|${row.amount || ''}`;
    // A row whose cid is ALREADY running on some tab is not a new job — it is the OTP (or the
    // PIN) for the job that is waiting for it. Queueing it would open a second invoice for the
    // same customer, so hand it straight to the live job instead.
    for (const [liveId, live] of workers) {
      if (!live.busy) continue;
      if (String(live.state.cid ?? '') !== String(cid)) continue;
      live.feedRow(row);
      hitCount++;
      console.log(`[${ts()}] w${liveId} row for a RUNNING cid=${cid} -> handed to the live job (not queued)`);
      return;
    }
    if (dupSeen.has(key)) {
      console.log(`[${ts()}] w${slot} duplicate row ignored (id ${fromId}) cid=${cid}`);
      return;
    }
    dupSeen.set(key, Date.now());
    hitCount++;
    // Persist immediately — before the row can be lost to a busy tab or a crash.
    try {
      fs.writeFileSync(
        path.join(JOB_DIR, `job-${slot}-${String(cid).replace(/[^\w.-]/g, '_')}.json`),
        JSON.stringify({ worker: slot, fromWorker: fromId, cid, deliveredAt: new Date().toISOString(), row }, null, 1));
    } catch (e) { console.log(`[${ts()}] w${slot} could not freeze row: ${e.message}`); }
    if (!startJob(slot, row)) {
      const q = queue.get(slot) || [];
      q.push(row);
      queue.set(slot, q);
      console.log(`[${ts()}] w${slot} busy — queued cid=${cid} (${q.length} waiting)`);
    }
  };

  // ---- browser watchdog ------------------------------------------------------
  // A dead CDP port is what silently killed the fleet: `wk.rePark()` awaited a browser that was
  // no longer there, the pump pass never returned, and polling stopped while the terminal looked
  // idle. Check the port every pass, relaunch Chrome if needed, then rebuild the parked tabs.
  let chromeOk = true;
  let chromeBusy = false;
  let lastChromeCheck = 0;
  const ensureChrome = async () => {
    if (NO_BROWSER) { chromeOk = true; return true; }
    if (Date.now() - lastChromeCheck < 4000) return chromeOk;
    lastChromeCheck = Date.now();
    let up = false;
    try { up = await cdpLib.isUp(); } catch (e) { up = false; }
    if (up) { chromeOk = true; return true; }
    chromeOk = false;
    if (chromeBusy) return false;
    chromeBusy = true;
    console.log(`[${ts()}] !! CDP :${cdpLib.CDP_PORT} not answering — relaunching the automation chrome ...`);
    try {
      chrome = cdpLib.launchDedicated({ profileDir: PROFILE_DIR });
      killChromeOnExit(chrome.child);
      const ok = await cdpLib.waitUp(25000);
      console.log(`[${ts()}] chrome relaunch ${ok ? 'OK' : 'FAILED'} (port ${cdpLib.CDP_PORT})`);
      chromeOk = ok;
      if (!ok) return false;
      for (const wk of workers.values()) wk.page = null;
      for (const wk of workers.values()) {
        try { await wk.rePark(); } catch (e) {}
      }
      console.log(`[${ts()}] tabs rebuilt after chrome relaunch`);
      return true;
    } catch (e) {
      console.log(`[${ts()}] chrome relaunch error: ${String(e.message).slice(0, 120)}`);
      return false;
    } finally { chromeBusy = false; }
  };

  // Re-park any tab whose page is gone. Every call is bounded: an unbounded rePark() is exactly
  // what hung the whole pump for 20+ minutes today.
  const repairTabs = async () => {
    if (NO_BROWSER) return;
    for (const w of IDS) {
      if (stopping) return;
      const wk = workers.get(w);
      if (!wk) continue;
      if (!wk.page || (wk.state && wk.state.status === 'repark_error')) {
        try {
          await Promise.race([
            wk.rePark(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('rePark timeout 25 s')), 25000)),
          ]);
        } catch (e) {
          console.log(`[${ts()}] w${w} rePark failed: ${String(e.message).slice(0, 90)}`);
        }
      }
    }
  };

  const pump = async () => {
    // never stack passes — but never silently stop either: remember we were skipped and
    // run immediately after the current pass finishes.
    if (pumpRunning) { pumpSkipped++; return; }
    pumpRunning = true;
    const passStart = Date.now();
    let passPolls = 0;
    try {
      // ---- browser watchdog: a dead Chrome must never stop the API poll ------
      if (!ONCE) await ensureChrome();

      // ---- alive proof --------------------------------------------------------
      // Silence used to look like "it's broken". Once a minute say exactly what was polled.
      if (Date.now() - lastBeat > 60000) {
        lastBeat = Date.now();
        const parked = [...workers.values()].filter(k => k.state && k.state.stage === 'parked').length;
        const running = [...workers.values()].filter(k => k.busy).length;
        console.log(`[${ts()}] poll alive: ${IDS.length} ids (${IDS[0]}..${IDS.at(-1)})  parked=${parked}/${IDS.length}  running=${running}  delivered=${hitCount}  queued=${[...queue.values()].reduce((a, q) => a + q.length, 0)}`);
      }

      // ---- poll: /api/get-data ---------------------------------------------
      // Rows are SINGLE-SHOT: the backend serves each row once and never again, so a tab that
      // skips its poll loses the job forever. That is why busy tabs still poll (rows are queued).
      // Each tab polls exactly ONE id: its own (51..65).
      {
        if (dupSeen.size > 1500) {
          const cut = Date.now() - 30 * 60 * 1000;
          for (const [k, at] of dupSeen) if (at < cut) dupSeen.delete(k);
        }
        // (a) NO /api/sessions. Ashik's rule (09:42): sessions is out of the picture completely —
        //     the ONLY source is get-data, and the only ids polled are 51..65. No dispatch hints,
        //     no hot bursts: just a straight sweep of our 15 ids every pass.

        for (const w of IDS) {
          if (stopping) return;
          const wk = workers.get(w);
          // A busy tab must STILL poll: delivery is single-shot, so skipping the poll destroys
          // the row. Fetched rows are queued and drained when the tab frees up.
          if (!wk.page) continue;                                   // retry next pass
          {
            const pid = w;
            try {
              const row = await fetchRow(pid);
              passPolls++;
              if (row) await acceptRow(w, row, pid);
              else failStreak.set(w, 0);
            } catch (e) {
              const n = (failStreak.get(w) || 0) + 1;
              failStreak.set(w, n);
              wk.set({ status: 'poll_error', error: String(e.message).slice(0, 120) });
              if (n === 1) console.log(`[${ts()}] w${w} poll error (id ${pid}): ${String(e.message).slice(0, 80)}`);
              if (n >= 3) await new Promise(r => setTimeout(r, 2000));
            }
          }
        }
      }
      // ---- tabs last: repair AFTER the poll so a sick browser can never starve delivery
      if (!ONCE) await repairTabs();
    } catch (e) {
      console.log(`[${ts()}] pump error: ${String(e.message).slice(0, 120)}`);
    } finally {
      pumpRunning = false;
      const parkedNow = [...workers.values()].filter(k => k.state && k.state.stage === 'parked').length;
      const runningNow = [...workers.values()].filter(k => k.busy).length;
      const queuedNow = [...queue.values()].reduce((a, q) => a + q.length, 0);
      setStatus(`[${ts()}] ${chromeOk ? 'chrome :' + cdpLib.CDP_PORT : 'CHROME DOWN'} | parked ${parkedNow}/${IDS.length} | running ${runningNow} | polls ${passPolls} | hits ${hitCount} | queued ${queuedNow} | ${Date.now() - passStart}ms`);
    }
  };

  console.log(`[${ts()}] all tabs parked. waiting for API data ...\n`);
  await pump();
  // setInterval can drift/skip under load; a self-rescheduling timer keeps every worker id on
  // a 5 s cadence for as long as the process lives. If a pass was skipped because one was
  // still running, the next one fires immediately (0 ms).
  let timer = null;
  const scheduleNext = () => {
    if (stopping) return;
    const delay = pumpSkipped > 0 ? 0 : POLL_MS;
    pumpSkipped = 0;
    timer = setTimeout(async () => {
      try { await pump(); } catch (e) { console.log(`[${ts()}] pump crash: ${String(e.message).slice(0, 120)}`); }
      scheduleNext();                     // reschedule even after a crash — polling never dies
    }, delay);
  };
  scheduleNext();

  const shutdown = (sig) => {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    console.log(`\n[${ts()}] ${sig} — stopping (closing tabs + chrome) ...`);
    (async () => {
      for (const wk of workers.values()) { try { await wk.closePage(); } catch (e) {} }
      if (chrome) { try { chrome.child.kill(); } catch (e) {} }
      process.exit(0);
    })();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });
