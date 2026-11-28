// cdp.js — minimal Chrome DevTools Protocol client + dedicated browser launch.
// No external deps; uses Node's global fetch (>=22) and WebSocket (Node 22+ global) or ws fallback.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

function findChrome() {
  for (const c of CHROME_CANDIDATES) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return null;
}

async function httpJson(u, timeoutMs = 3000, method = 'GET') {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(u, { signal: ctl.signal, method });
    const txt = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status} ${u.replace(/\?.*$/, '')}: ${txt.slice(0, 120)}`);
    if (!txt) return {};
    return JSON.parse(txt);
  } finally { clearTimeout(to); }
}

async function isUp() {
  try { await httpJson(`http://127.0.0.1:${CDP_PORT}/json/version`, 2000); return true; }
  catch (e) { return false; }
}

// Dedicated automation browser: own user-data-dir, own port, fixed window, no sync/no first run.
// `child` is returned so the runner can kill this browser when the script stops.
// When chrome is ALREADY running, a second launch would just hand the URL to the existing
// instance and exit — so `fresh` tells the caller whether this is a real independent browser.
function launchDedicated({ profileDir, port = CDP_PORT, width = 1280, height = 900, headless = false } = {}) {
  const exe = findChrome();
  if (!exe) throw new Error('chrome.exe not found');
  const dir = profileDir || path.join(os.homedir(), '.openclaw', 'auto-chrome');
  fs.mkdirSync(dir, { recursive: true });
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--no-service-autorun',
    '--password-store=basic',
    '--use-mock-keychain',
    '--metrics-recording-only',
    `--window-size=${width},${height}`,
    '--window-position=40,40',
    headless ? '--headless=new' : '--start-maximized',
    'about:blank',
  ];
  // stdio 'ignore' + no `unref()`: the runner owns this child and kills it on exit.
  // IMPORTANT: if Chrome is already running (any window), a plain launch just forwards the
  // URL to that instance and exits — the CDP port never opens. Users' normal browsing closes
  // that trap for us: we detect it and re-run the launcher with --user-data-dir forced.
  const child = spawn(exe, args, { detached: false, stdio: 'ignore' });
  return { pid: child.pid, child, exe, dir, port, args };
}

async function waitUp(ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await isUp()) return true;
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

// ---- WebSocket transport ----
let WSImpl = null;
try { WSImpl = globalThis.WebSocket; } catch (e) {}
if (!WSImpl) { try { WSImpl = require('ws'); } catch (e) {} }

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
  }
  static async connect(wsUrl) {
    const c = new CDP(wsUrl);
    await c._open();
    return c;
  }
  _open() {
    return new Promise((res, rej) => {
      const ws = new WSImpl(this.wsUrl);
      this.ws = ws;
      const to = setTimeout(() => rej(new Error('ws open timeout')), 10000);
      const onOpen = () => { clearTimeout(to); res(); };
      const onErr = (e) => { clearTimeout(to); rej(new Error('ws error: ' + (e.message || e))); };
      if (typeof ws.on === 'function') {
        ws.on('open', onOpen); ws.on('error', onErr);
        ws.on('message', (d) => this._msg(typeof d === 'string' ? d : d.toString()));
        ws.on('close', () => { this.closed = true; for (const [, p] of this.pending) p.rej(new Error('ws closed')); this.pending.clear(); });
      } else {
        ws.addEventListener('open', onOpen);
        ws.addEventListener('error', onErr);
        ws.addEventListener('message', (ev) => this._msg(ev.data));
        ws.addEventListener('close', () => { this.closed = true; for (const [, p] of this.pending) p.rej(new Error('ws closed')); this.pending.clear(); });
      }
    });
  }
  _msg(raw) {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.id && this.pending.has(m.id)) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p.rej(new Error(m.error.message + ' ' + JSON.stringify(m.error.data || '')));
      else p.res(m.result);
    } else if (m.method) {
      const hs = this.handlers.get(m.method);
      if (hs) for (const h of hs) { try { h(m.params); } catch (e) {} }
    }
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error('ws closed'));
    const id = ++this.id;
    return new Promise((res, rej) => {
      const to = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`cdp timeout ${method} ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        res: (v) => { clearTimeout(to); res(v); },
        rej: (e) => { clearTimeout(to); rej(e); },
      });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(to); this.pending.delete(id); rej(e); }
    });
  }
  async evaluate(expression, { awaitPromise = true, timeoutMs = 30000 } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise, userGesture: true,
    }, timeoutMs);
    if (r.exceptionDetails) {
      const t = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
      throw new Error('eval: ' + t);
    }
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function targets() { return httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`); }

async function attach(targetId) {
  const list = await targets();
  const t = list.find(x => x.id === targetId) || list.find(x => x.id.startsWith(String(targetId)));
  if (!t) throw new Error('no target ' + targetId);
  return CDP.connect(t.webSocketDebuggerUrl);
}

async function newPage(url = 'about:blank', _ctx) {
  // Chrome 111+ requires PUT for /json/new. A separate --user-data-dir / port per fleet
  // gives the isolation we need (see start-chrome.ps1), so no browser-context juggling here.
  const r = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, 20000, 'PUT');
  const t = Array.isArray(r) ? r[0] : r;
  if (!t || !t.id) throw new Error('json/new failed');
  return { id: t.id, cdp: await CDP.connect(t.webSocketDebuggerUrl) };
}

async function closePage(targetId, _ctx) {
  for (const m of ['GET', 'PUT']) {
    try { await httpJson(`http://127.0.0.1:${CDP_PORT}/json/close/${targetId}`, 8000, m); return true; }
    catch (e) {}
  }
  return false;
}

module.exports = {
  CDP_PORT, findChrome, launchDedicated, isUp, waitUp, targets, attach, newPage, closePage,
  httpJson, CDP,
};
