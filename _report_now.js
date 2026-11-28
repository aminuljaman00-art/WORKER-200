// One-shot: fire the SHOW_CODE report the worker failed to send (code screen is already up).
const { API_BASE } = require('./lib/config');

const cid = process.argv[2];
const worker = process.argv[3];
const status = process.argv[4] || 'SHOW_CODE';

(async () => {
  const url = `${API_BASE}/api/report?status=${encodeURIComponent(status)}&id=${encodeURIComponent(cid)}&worker=${encodeURIComponent(worker)}`;
  const r = await fetch(url, { cache: 'no-store' });
  console.log(status, 'cid=' + cid, 'w=' + worker, '->', r.status, (await r.text()).slice(0, 120));
  const d = await (await fetch(`${API_BASE}/api/db?path=sessions/${cid}`, { cache: 'no-store' })).json();
  console.log('after:', JSON.stringify({ waitingFor: d.waitingFor, lastActionTrigger: d.lastActionTrigger, processed: d.processedByAutomation }));
})();
