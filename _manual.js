// _manual.js - MANUAL driver for the 51..65 fleet. SAME LOGIC as runner.js, no /api/sessions.
//
//   node _manual.js                 # poll 51..65 forever, run every row that arrives
//   node _manual.js --once          # one sweep of the 15 ids, print what came back
//   node _manual.js --ids 51,57     # only these ids
//   node _manual.js --gap 300       # ms between two id requests (default 250 -> full sweep ~3.7 s)
//   node _manual.js --row "500,01949384534,NONE,SESS-123,5862" --slot 51
//                                   # run ONE row handed over by hand (same flow), no polling
//
// What it does, exactly like the runner:
//   1. GET /api/get-data?worker=N for N in 51..65 (the ONLY source; sessions is not used)
//   2. CSV row = balance,phone,otp,customer_id,pin   ("NONE" = absent)
//   3. freeze the row to jobs\ BEFORE touching the portal
//   4. Worker.runJob(row): postpaid -> 01333768106 -> amount -> invoice -> Nagad -> account ->
//      OTP wait -> PIN -> result -> report (the untouched worker.js logic)
//   5. tab re-parks on a fresh page after the job (success keeps the tab open)
'use strict';

const path = require('path');
const fs = require('fs');

const cdpLib = require('./lib/cdp');
const { API_BASE } = require('./lib/config');
const { Worker } = require('./worker');

const ROOT = __dirname;
const LOG_DIR = path.join(ROOT, 'logs');
const STATE_DIR = path.join(ROOT, 'state');
const JOB_DIR = path.join(ROOT, 'jobs');
const PROFILE_DIR = path.join(ROOT, 'chrome-profile');

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const ONCE = argv.includes('--once');
const ROW_ARG = argOf('--row', '');
const SLOT_ARG = Number(argOf('--slot', 51));
const GAP = Number(argOf('--gap', 250));
const IDS = String(argOf('--ids', '')).trim()
  ? String(argOf('--ids')).split(',').map(x => Number(x.trim())).filter(Number.isFinite)
  : Array.from({ length: 15 }, (_, k) => 51 + k);

const ts = () => new Date().toLocaleTimeString('en-GB');
const log = (...a) => console.log(`[${ts()}]`, ...a);

fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(STATE_DIR, { recursive: true });
fs.mkdirSync(JOB_DIR, { recursive: true });
fs.mkdirSync(path.join(JOB_DIR, 'done'), { recursive: true });

// ---------- delivery channel: /api/get-data only ---------------------------
async function fetchRow(w) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(`${API_BASE}/api/get-data?worker=${w}`, {
      signal: ctl.signal,
      headers: { 'cache-control': 'no-cache' },
    });
    const txt = (await r.text()).trim();
    if (!txt || /^NO_DATA/i.test(txt) || txt.startsWith('{')) return null;
    const row = parseCsvRow(txt);
    if (row) {
      log(`*** RAW HIT w${w}: ${txt.slice(0, 220)}`);
      row.__fromWorker = w;
    }
    return row;
  } finally {
    clearTimeout(to);
  }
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

// ---------- job driver (same flow as runner.startJob) ---------------------
const workers = new Map(IDS.map(id => [id, new Worker({ id, logDir: LOG_DIR, stateDir: STATE_DIR })]));
const queue = [];
let busy = 0;
let hits = 0;
let stopping = false;

function freeze(slot, row) {
  const cid = row.customer_id;
  try {
    fs.writeFileSync(
      path.join(JOB_DIR, `job-${slot}-${String(cid).replace(/[^\w.-]/g, '_')}.json`),
      JSON.stringify({ worker: slot, fromWorker: row.__fromWorker, cid, deliveredAt: new Date().toISOString(), row }, null, 1));
  } catch (e) { log(`w${slot} could not freeze row: ${e.message}`); }
}

async function runJob(slot, row) {
  const wk = workers.get(slot);
  busy++;
  log(`>>> DATA worker=${slot} cid=${row.customer_id}`);
  console.log('    row : ' + JSON.stringify(row));
  try {
    await wk.runJob(row);
    log(`<<< worker=${slot} job ended stage=${wk.state.stage} status=${wk.state.status}`);
  } catch (e) {
    log(`<<< worker=${slot} JOB ERROR ${e.message}`);
    wk.log('manual job error: ' + e.message);
  } finally {
    busy--;
    // success keeps the tab (that is the rule); anything else gets a fresh parked page
    if (wk.state.stage !== 'success') {
      try { await wk.closePage(); } catch (_) {}
      try { await wk.rePark(); } catch (e) { log(`w${slot} rePark failed: ${e.message}`); }
    }
  }
}

function accept(slot, row) {
  hits++;
  freeze(slot, row);
  queue.push({ slot, row });
  if (busy === 0) drain();
  else log(`w${slot} busy — row queued (${queue.length} waiting)`);
}

function drain() {
  while (queue.length && busy < 1) {
    const { slot, row } = queue.shift();
    runJob(slot, row);
  }
}

// ---------- main ----------------------------------------------------------
(async () => {
  log(`API ${API_BASE}`);
  log(`ids ${IDS.join(',')}  |  gap ${GAP}ms  |  ${ONCE ? 'one sweep' : 'continuous'}`);

  if (!(await cdpLib.isUp())) {
    log(`launching dedicated chrome (profile ${PROFILE_DIR}) ...`);
    cdpLib.launchDedicated({ profileDir: PROFILE_DIR });
    const ok = await cdpLib.waitUp(25000);
    if (!ok) { log('CDP did not come up — aborting'); process.exit(1); }
    log('chrome up');
  } else {
    log('chrome already up on :' + cdpLib.CDP_PORT);
  }

  // ---- one row handed over by hand: run it through the identical flow -------------
  if (ROW_ARG) {
    const row = ROW_ARG.trim().startsWith('{')
      ? JSON.parse(ROW_ARG)
      : parseCsvRow(ROW_ARG);
    if (!row) { log('--row could not be parsed as CSV or JSON'); process.exit(1); }
    row.__fromWorker = Number(row.__fromWorker || SLOT_ARG);
    const slot = Number(SLOT_ARG);
    log(`manual row -> slot ${slot} cid=${row.customer_id}`);
    if (!workers.has(slot)) workers.set(slot, new Worker({ id: slot, logDir: LOG_DIR, stateDir: STATE_DIR }));
    accept(slot, row);
    const untilRow = Date.now() + 6 * 60 * 1000;
    while ((busy || queue.length) && Date.now() < untilRow) await new Promise(r => setTimeout(r, 1000));
    log(`manual row finished. hits=${hits}`);
    return;
  }

  let sweep = 0;
  while (!stopping) {
    sweep++;
    let got = 0;
    for (const w of IDS) {
      if (stopping) break;
      try {
        const row = await fetchRow(w);
        if (row) { accept(w, row); got++; }
      } catch (e) {
        log(`w${w} poll error: ${String(e.message).slice(0, 80)}`);
      }
      await new Promise(r => setTimeout(r, GAP));
    }
    if (sweep % 10 === 0 || got) {
      log(`sweep #${sweep}  ids=${IDS.length}  hits=${hits}  running=${busy}  queued=${queue.length}`);
    }
    if (ONCE) break;
  }

  // wait for queued jobs before exiting
  const until = Date.now() + 6 * 60 * 1000;
  while ((busy || queue.length) && Date.now() < until) await new Promise(r => setTimeout(r, 1000));
  log(`done. hits=${hits} running=${busy} queued=${queue.length}`);
})().catch(e => { console.error('FATAL', e); process.exit(1); });

process.on('SIGINT', () => { stopping = true; log('SIGINT — finishing current job ...'); });
