// nagad.js — OTP / PIN stage + result detection on the Nagad checkout,
// plus the report API calls (verbatim semantics from termuxmod Nagad-Airtel worker12.js).
'use strict';

const { sleep, checkoutInfo, pageText } = require('./portal');

const { API_BASE } = require('./config');

// ---- text tables (same Bengali/English markers as the reference device script) ----
const SUCCESS_TEXTS = [
  'অভিনন্দন', 'রিচার্জটি সম্পন্ন', 'সফলভাবে', 'অসাধারণ', 'সেভ করেছেন',
  'successful', 'successfully', 'Payment Successful',
];
const RECHARGE_SUCCESS_TEXTS = ['অভিনন্দন', 'রিচার্জটি সম্পন্ন'];
const WRONG_TEXTS = ['ভুল', 'সঠিক', 'incorrect', 'wrong', 'invalid', 'Invalid'];
// explicit "rejected" messages only — 'পিন'/'PIN' alone appears on the form labels,
// so a loose WRONG_TEXTS match would fire on every render.
const DECLINE_TEXTS = ['ভুল', 'incorrect', 'Invalid OTP', 'invalid pin', 'Wrong', 'wrong'];
const EXPIRED_TEXTS = ['মেয়াদ', 'সময় শেষ', 'expired', 'Expired', 'session'];
const PIN_PAGE_TEXTS = ['PIN', 'পিন', 'Enter your PIN', 'PIN Number'];
const OTP_PAGE_TEXTS = ['Enter Verification Code', 'OTP', 'Verification Code'];

const SUBMIT_NO_RESULT_MS = 25000;
const MAX_OTP_ATTEMPTS = 3;
const MAX_PIN_ATTEMPTS = 2;
const SILENT_FAIL_GRACE_MS = 8000;

function hasAny(txt, list) { return list.some(t => txt.includes(t)); }

// ---- reports (fire-and-forget GET, exactly like the device script) ----
async function reportRaw(url) {
  try {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 10000);
    const r = await fetch(url, { signal: ctl.signal, headers: { 'cache-control': 'no-cache' } });
    clearTimeout(to);
    const body = await r.text();
    return { ok: r.ok, status: r.status, body: body.slice(0, 200) };
  } catch (e) {
    return { ok: false, status: 0, body: String(e.message).slice(0, 200) };
  }
}

function reportUrl(status, cid, worker) {
  return `${API_BASE}/api/report?status=${encodeURIComponent(status)}&id=${encodeURIComponent(cid)}&worker=${encodeURIComponent(worker)}`;
}

async function sendReport(status, cid, worker) {
  const r = await reportRaw(reportUrl(status, cid, worker));
  console.log(`   report ${status} cid=${cid} w=${worker} -> ${r.status} ${r.body.slice(0, 60)}`);
  return r;
}

const DONE_STATUSES = ['WRONG_NUMBER', 'REVIEW', 'REVERIFY_BALANCE'];

async function sendReportWithDone(status, cid, worker) {
  const r = await sendReport(status, cid, worker);
  if (DONE_STATUSES.includes(status)) await sendReport('DONE', cid, worker);
  return r;
}

async function reportLoanFailed(cid, worker) {
  const r = await reportRaw(`${API_BASE}/api/loan-failed?id=${encodeURIComponent(cid)}&worker=${encodeURIComponent(worker)}`);
  console.log(`   loan-failed cid=${cid} w=${worker} -> ${r.status}`);
  return r;
}

// ---- OTP / PIN entry ----
// Nagad uses one input (verify-account) for the OTP, and a similar box for the PIN.
async function fillCode(cdp, value) {
  const code = String(value).replace(/\D/g, '');
  const ok = await cdp.evaluate(`(() => {
    const all = [...document.querySelectorAll('input')];
    // prefer the OTP box, then any visible text/number field
    let el = document.querySelector('input#otp') ||
             document.querySelector('input[name="otp"]') ||
             all.find(e => e.offsetParent !== null && e.type !== 'hidden' && e.type !== 'checkbox');
    if (!el) el = all.find(e => e.type !== 'hidden' && e.type !== 'checkbox');
    if (!el) return 'no-input';
    el.focus(); el.click();
    try { el.select(); } catch (e) {}
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, '');
    setter.call(el, ${JSON.stringify(code)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    return el.value || '';
  })()`, { timeoutMs: 15000 });
  if (ok === 'no-input') throw new Error('no code input');
  await sleep(250);
  return ok;
}

async function clickProceedOn(cdp) {
  // Nagad swaps screens fast; during a document swap the evaluate throws. Retry instead of dying.
  for (let i = 0; i < 10; i++) {
    try {
      const r = await cdp.evaluate(`(() => {
        const b = [...document.querySelectorAll('button, input[type=submit]')]
          .find(x => /^\\s*Proceed\\s*$/i.test((x.innerText || x.value || '')) && !x.disabled);
        if (!b) return 'no-proceed';
        b.click();
        return 'clicked';
      })()`, { timeoutMs: 15000 });
      if (r === 'clicked') return r;
    } catch (e) { /* detached doc / null node mid-swap */ }
    await sleep(400);
  }
  return 'no-proceed';
}

// Wait for the stage to change away from `fromStage`, or detect success/expiry.
// Returns { stage, text, finished }.
async function waitStage(cdp, fromStage, timeoutMs) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    const info = await checkoutInfo(cdp);
    const txt = await pageText(cdp);
    if (hasAny(txt, SUCCESS_TEXTS)) return { ...info, text: txt, finished: 'success' };
    if (info.stage !== fromStage) return { ...info, text: txt, finished: null };
    last = info;
    await sleep(700);
  }
  return { ...(last || {}), text: await pageText(cdp), finished: 'timeout' };
}

// Same as waitStage, but tolerates a Nagad form that RE-RENDERS the same stage
// (nagad re-shows the OTP page on a rejected PIN, so `stage changed` is not a
// reliable "declined" signal). Returns on: success text, expiry text, an explicit
// error message, or SUBMIT_NO_RESULT_MS elapsed since submit.
// OTP submit: exactly ONE dump check (Ashik's rule) - wait a fixed beat, read the page once.
const SUBMIT_ONCE_MS = 2000;

async function waitSubmitOutcomeOnce(cdp, fromStage, settleMs = SUBMIT_ONCE_MS) {
  await sleep(settleMs);
  const info = await checkoutInfo(cdp);
  const txt = await pageText(cdp);
  let finished = 'noresult';
  if (hasAny(txt, SUCCESS_TEXTS)) finished = 'success';
  else if (hasAny(txt, EXPIRED_TEXTS)) finished = 'expired';
  else if (hasAny(txt, DECLINE_TEXTS)) finished = 'declined';
  else if (info.stage !== fromStage) finished = 'moved';
  console.log(`   [submit] one dump @${Math.round(settleMs / 1000)}s -> ${finished}` +
    `${info.stage ? ' (stage ' + info.stage + ')' : ''} | ` +
    String(txt || '').replace(/\s+/g, ' ').slice(0, 200));
  return { ...info, text: txt, finished };
}

// PIN submit: unchanged behaviour - poll the page until something recognisable shows up.
async function waitSubmitOutcome(cdp, fromStage, timeoutMs = SUBMIT_NO_RESULT_MS) {
  const start = Date.now();
  const end = start + timeoutMs;
  // Nagad leaves the PREVIOUS attempt's error ("wrong code") on the page while the next submit is
  // in flight, so an immediate text match would report a false WRONG_PIN/OTP 0.04 s after the
  // click. Only pay that grace when the page ALREADY carries an error text before we submit -
  // on a clean page (typical first attempt) anything that shows up is fresh, so react fast.
  const base = String((await pageText(cdp)) || '');
  const stale = hasAny(base, DECLINE_TEXTS) || hasAny(base, EXPIRED_TEXTS);
  const GRACE_MS = stale ? 2500 : 600;
  let last = null;
  while (Date.now() < end) {
    const info = await checkoutInfo(cdp);
    const txt = await pageText(cdp);
    if (Date.now() - start > GRACE_MS) {
      if (hasAny(txt, SUCCESS_TEXTS)) return { ...info, text: txt, finished: 'success' };
      if (hasAny(txt, EXPIRED_TEXTS)) return { ...info, text: txt, finished: 'expired' };
      if (hasAny(txt, DECLINE_TEXTS)) return { ...info, text: txt, finished: 'declined' };
    }
    if (info.stage !== fromStage) return { ...info, text: txt, finished: 'moved' };
    last = info;
    await sleep(700);
  }
  // Nothing changed and nothing recognisable was shown: log what Nagad actually says, otherwise a
  // silent page and a real rejection look identical in the log (both become 'noresult').
  const finalTxt = await pageText(cdp);
  console.log('   [submit] noresult after ' + Math.round(timeoutMs / 1000) + 's, page text: ' +
    String(finalTxt || '').replace(/\s+/g, ' ').slice(0, 220));
  return { ...(last || {}), text: finalTxt, finished: 'noresult' };
}

module.exports = {
  API_BASE, SUCCESS_TEXTS, RECHARGE_SUCCESS_TEXTS, WRONG_TEXTS, DECLINE_TEXTS, EXPIRED_TEXTS,
  OTP_PAGE_TEXTS, PIN_PAGE_TEXTS, SUBMIT_NO_RESULT_MS, MAX_OTP_ATTEMPTS, MAX_PIN_ATTEMPTS,
  SILENT_FAIL_GRACE_MS, hasAny,
  reportRaw, reportUrl, sendReport, sendReportWithDone, reportLoanFailed,
  fillCode, clickProceedOn, waitStage, waitSubmitOutcome, waitSubmitOutcomeOnce,
};
