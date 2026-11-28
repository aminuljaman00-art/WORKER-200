// _watchassign.js - DIAGNOSTIC ONLY. Watches /api/sessions for new deliveries and prints which
// worker id each row was served to. It never consumes data (get-data is untouched) - it is a
// read-only observer, so it cannot steal a customer's row.
'use strict';
const { API_BASE } = require('./lib/config');

const seen = new Set();
const ts = () => new Date().toLocaleTimeString('en-GB');

(async () => {
  console.log(`[${ts()}] watching deliveries on ${API_BASE}`);
  for (;;) {
    try {
      const r = await fetch(`${API_BASE}/api/sessions`, { cache: 'no-store' });
      const m = await r.json();
      const now = Date.now();
      for (const s of Object.values(m || {})) {
        const at = Number(s.lastDataSentAt || 0);
        if (!at) continue;
        if (now - at > 180000) continue;
        const k = s.id + '|' + at;
        if (seen.has(k)) continue;
        seen.add(k);
        console.log(`[${ts()}] SERVE cid=${s.id} worker=${JSON.stringify(s.assignedWorker)} type=${s.lastDataType} data=${String(s.lastAutomationData || '').slice(0, 60)}`);
      }
    } catch (e) {
      console.log(`[${ts()}] watch error ${String(e.message).slice(0, 60)}`);
    }
    await new Promise(r => setTimeout(r, 2000));
  }
})();
