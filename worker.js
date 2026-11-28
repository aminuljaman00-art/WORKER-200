// worker.js — one worker = one portpos/Nagad job on ONE chrome tab.
// Exact plan flow: poll 5s → postpaid → number → amount → continue → mobile+nagad → pay
// → nagad account → otp → pin → result → report.
'use strict';
const path = require('path');
const fs = require('fs');

const cdpLib = require('./lib/cdp');
const P = require('./lib/portal');
const N = require('./lib/nagad');

const JOB_BUDGET_MS = 5 * 60 * 1000;

// ---- FIXED PORTAL TARGET --------------------------------------------------
// The portal's "Mobile Number" field is ALWAYS this number (Ashik's rule, 07:09 PST).
// The number that comes from the API is used ONLY at the Nagad gateway, as the sender /
// paying account — never on the portal form.
const TARGET_PHONE = '01355530295';

// How long a job may sit on the customer's OTP screen waiting for the code. Must stay inside
// JOB_BUDGET_MS so the worker always frees itself. Pressing nothing is safe; typing a wrong
// code burns one of the customer's 3 OTP attempts, so we never guess.
const WAIT_OTP_MS = 4 * 60 * 1000;
// The PIN can also arrive after the OTP (customer types it on the site). Wait for a real PIN
// instead of typing "NONE" and burning one of the 2 allowed attempts.
const WAIT_PIN_MS = 3 * 60 * 1000;

class Worker {
  constructor({ id, ctx, logDir, stateDir }) {
    this.id = id;                       // worker id (51..65)
    this.worker = id;                   // fleet slot (51..65)
    // The backend dispatches rows by ITS OWN worker id (observed: 1..15), which is not always
    // our slot number. Reports must echo the id the row actually arrived on, so every report
    // call uses this field instead of the slot.
    this.reportAs = id;
    this.ctx = ctx || null;             // optional incognito browser context for isolation
    this.page = null;                   // { id, cdp }
    this.logDir = logDir;
    this.stateDir = stateDir;
    this.aborted = false;               // set by stop() so long waits bail out fast
    this.state = { worker: id, status: 'idle', cid: null, invoice: null, stage: null, attempts: {}, deadline: null };
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    // ---- crash-safe job files -------------------------------------------------
    // The backend serves each row exactly ONCE and then flips it to NONE. If the process dies
    // mid-job (or a tab is closed) the row is gone forever. So every delivered row is written
    // to state\job-<id>.json BEFORE a single portal action, and the tab's live state is kept in
    // state\worker-<id>.json while the job runs. Only a confirmed job end deletes the job file.
    this.jobsDir = path.join(path.dirname(stateDir), 'jobs');
    fs.mkdirSync(this.jobsDir, { recursive: true });
  }

  jobPath(cid) {
    const safe = String(cid).replace(/[^\w.-]/g, '_');
    return path.join(this.jobsDir, `job-${this.id}-${safe}.json`);
  }

  // Persist the raw delivered row so the job can be resumed/inspected even after the API
  // forgets it. Written on delivery, refreshed on every stage change.
  saveJob(row, extra) {
    try {
      const cid = row.customer_id ?? row.cid ?? row.id;
      const prev = (() => { try { return JSON.parse(fs.readFileSync(this.jobPath(cid), 'utf8')); } catch (_) { return null; } })();
      const rec = Object.assign(
        { worker: this.id, cid, deliveredAt: new Date().toISOString(), row },
        prev || {},
        { worker: this.id, cid, row, lastUpdate: new Date().toISOString() },
        extra || {},
      );
      fs.writeFileSync(this.jobPath(cid), JSON.stringify(rec, null, 1));
      return this.jobPath(cid);
    } catch (e) { this.log('saveJob failed: ' + e.message); return null; }
  }

  loadJob(cid) {
    try { return JSON.parse(fs.readFileSync(this.jobPath(cid), 'utf8')); } catch (_) { return null; }
  }

  // Called only when the job has TRULY ended (success / all attempts burned / reviewed).
  clearJob(cid, reason) {
    try {
      const p = this.jobPath(cid);
      if (fs.existsSync(p)) {
        const done = Object.assign(this.loadJob(cid) || {}, { endedAt: new Date().toISOString(), endReason: reason || '' });
        fs.writeFileSync(path.join(this.jobsDir, 'done', `job-${this.id}-${String(cid).replace(/[^\w.-]/g, '_')}-${Date.now()}.json`), JSON.stringify(done, null, 1));
        fs.unlinkSync(p);
      }
    } catch (e) { this.log('clearJob failed: ' + e.message); }
  }

  log(msg) {
    const line = `[${new Date().toISOString().slice(11, 19)}] w${this.id} ${msg}`;
    console.log(line);
    try { fs.appendFileSync(path.join(this.logDir, `worker-${this.id}.log`), line + '\r\n'); } catch (e) {}
  }

  save() {
    try { fs.writeFileSync(path.join(this.stateDir, `worker-${this.id}.json`), JSON.stringify(this.state, null, 1)); } catch (e) {}
  }

  set(patch) {
    Object.assign(this.state, patch);
    this.save();
    // keep the on-disk job record in step with the live job (stage, invoice, attempts)
    if (this.state.cid && this.state.status !== 'idle' && this.state.status !== 'ready') {
      try { this.saveJob(this.state.row || { customer_id: this.state.cid }, { state: Object.assign({}, this.state) }); } catch (e) {}
    }
  }

  get busy() { return ['running', 'starting'].includes(this.state.status); }

  async ensurePage(url = 'about:blank') {
    if (this.page && !this.page.cdp.closed) return this.page;
    const pg = await cdpLib.newPage(url, this.ctx);
    pg.cdp.on('Page.frameNavigated', () => {});
    this.page = pg;
    return pg;
  }

  async closePage() {
    if (!this.page) return;
    try { this.page.cdp.close(); } catch (e) {}
    try { await cdpLib.closePage(this.page.id, this.ctx); } catch (e) {}
    this.page = null;
  }

  // ---- resolve row fields (api field names may vary; detect defensively) ----
  static get TARGET_PHONE() { return TARGET_PHONE; }
  static pick(row, names) {
    for (const n of names) {
      for (const k of Object.keys(row)) {
        // The backend signals "not available" with the literal string NONE (e.g. otp=NONE).
        // Treat it as absent instead of passing "NONE" into the portal as a real value.
        if (k.toLowerCase() === n.toLowerCase() && row[k] !== '' && row[k] != null &&
            !/^NONE$/i.test(String(row[k]).trim())) return row[k];
      }
    }
    return null;
  }

  // "500,01826067263,NONE,SESS-...,7997" -> balance, phone, otp, customer_id, pin
  static _csvRow(t) {
    const s = String(t || '').trim();
    if (!s || s.startsWith('{') || !s.includes(',')) return null;
    const p = s.split(',').map(x => x.trim());
    if (p.length < 4) return null;
    const [balance, phone, otp, cid, pin] = p;
    if (!cid) return null;
    return { customer_id: cid, phone, amount: balance, otp, pin };
  }

  static parseRow(row) {
    // Field names as they actually arrive from /api/get-data (verified against every row the
    // backend has ever dispatched — it is a FLAT object, and there is NO nagad/account field:
    //   { customer_id / id, phone, amount, otp, pin }
    // The sender/Nagad wallet is the customer's own phone number, exactly like worker12.js.
    const customerId = Worker.pick(row, ['customer_id', 'cid', 'id']) ??
      Worker.pick(row, ['session_id', 'sessionId', 'order_id']);
    const phone = Worker.pick(row, ['phone', 'mobile', 'number', 'mobile_number', 'initialPhone']);
    const amount = Worker.pick(row, ['amount', 'tk', 'recharge_amount', 'balance', 'userBalance']);
    const otp = Worker.pick(row, ['otp', 'code', 'verification_code', 'gatewayOtp']);
    const pin = Worker.pick(row, ['pin', 'nagad_pin']);
    // Only an explicitly different wallet is used; otherwise the phone is the Nagad account.
    const acct = Worker.pick(row, [
      'nagad_account', 'nagad_account_number', 'nagad', 'account', 'account_number',
      'sender', 'from', 'wallet', 'nagad_no', 'nagad_number', 'pay_account', 'mobile_ac',
      'gatewayPhone',
    ]) || phone;
    return { phone, amount, otp, pin, acct, customerId };
  }

  // ---- re-park after a job --------------------------------------------------
  // Every job ends with its tab closed (or left open only on a success screen),
  // so the worker must open a FRESH tab and park it on the portal again.
  async rePark() {
    if (this.page && !this.page.cdp.closed) return;   // success screen tab stays open
    try {
      const { cdp } = await this.ensurePage('about:blank');
      await P.openPortal(cdp);
      await P.selectPostpaid(cdp);
      await P.fillNumberAmount(cdp, TARGET_PHONE, '30').catch(() => {});
      this.set({ status: 'ready', stage: 'parked', cid: null });
      this.log('re-parked on portal');
    } catch (e) {
      this.log('re-park failed: ' + e.message);
      this.set({ status: 'idle', stage: 'repark_error' });
    }
  }

  // Poll /api/get-data for this worker until the same customer_id comes back with a REAL otp
  // (the backend fills it in when the customer types the code on the site). Gives up after
  // waitMs. The `otp` COLUMN is what the customer's site types, so prefer it and only fall back
  // to any other credential the row carries.
  // WAIT_OTP_MS so the tab never hangs forever.
  async waitForOtpRow(cid, timeoutMs = 120000) {
    const end = Date.now() + timeoutMs;
    const { API_BASE } = require('./lib/config');
    while (Date.now() < end) {
      if (this.aborted) return null;
      // The poll loop in runner.js may already have pulled this cid's OTP row for us (it polls the
      // same ids, and a row is served only once). In that case it calls feedRow() and we take the
      // code from memory instead of waiting for an HTTP row that will never come again.
      if (this.inbox) {
        const fed = this.inbox;
        this.inbox = null;
        const fid = fed.customer_id ?? fed.cid ?? fed.id;
        const fotp = String(fed.otp ?? '').trim();
        if (String(fid) === String(cid) && fotp && !/^NONE$/i.test(fotp)) {
          this.log('otp handed over by runner: len=' + fotp.length);
          return fotp;
        }
      }
      try {
        const r = await fetch(`${API_BASE}/api/get-data?worker=${this.reportAs}`, { cache: 'no-store' });
        const body = (await r.text()).trim();
        if (!/^NO_DATA$/i.test(body)) {
          let row = null;
          if (body.includes(',')) row = Worker._csvRow(body);
          else { try { row = JSON.parse(body.slice(body.indexOf('{'))); } catch (_) {} }
          if (row) {
            const id = row.customer_id ?? row.cid ?? row.id;
            const otp = row.otp ?? row.code ?? row.verification_code;
            if (String(id) === String(cid) && otp && !/^NONE$/i.test(String(otp).trim())) {
              this.log('otp arrived from api: len=' + String(otp).length);
              return String(otp).trim();
            }
          }
        }
      } catch (e) { /* transient — keep polling */ }
      await P.sleep(1500);
    }
    return null;
  }

  // Same as waitForOtpRow, but for the PIN field.
  async waitForPinRow(cid, timeoutMs = 180000) {
    const end = Date.now() + timeoutMs;
    const { API_BASE } = require('./lib/config');
    while (Date.now() < end) {
      if (this.aborted) return null;
      if (this.inbox) {
        const fed = this.inbox;
        this.inbox = null;
        const fid = fed.customer_id ?? fed.cid ?? fed.id;
        const fpin = String(fed.pin ?? '').trim();
        if (String(fid) === String(cid) && fpin && !/^NONE$/i.test(fpin)) {
          this.log('pin handed over by runner: len=' + fpin.length);
          return fpin;
        }
      }
      try {
        const r = await fetch(`${API_BASE}/api/get-data?worker=${this.reportAs}`, { cache: 'no-store' });
        const body = (await r.text()).trim();
        if (!/^NO_DATA$/i.test(body)) {
          let row = null;
          if (body.includes(',')) row = Worker._csvRow(body);
          else { try { row = JSON.parse(body.slice(body.indexOf('{'))); } catch (_) {} }
          if (row) {
            const id = row.customer_id ?? row.cid ?? row.id;
            const pin = row.pin ?? row.pinCode;
            if (String(id) === String(cid) && pin && !/^NONE$/i.test(String(pin).trim())) {
              this.log('pin arrived from api: len=' + String(pin).length);
              return String(pin).trim();
            }
          }
        }
      } catch (e) { /* transient - keep polling */ }
      await P.sleep(1500);
    }
    return null;
  }

  // Hand a row that arrived on our own poll (same cid, still running) to the live job.
  feedRow(row) { this.inbox = row; }

  async runJob(row) {
    const t = Worker.parseRow(row);
    const cid = t.customerId;
    // FREEZE the row to disk before touching the portal: the API will never serve it again.
    // row.__fromWorker = the backend worker id this row was served to (may differ from the slot)
    if (row && row.__fromWorker != null) this.reportAs = row.__fromWorker;
    const jobFile = this.saveJob(row, { parsed: t, startedAt: new Date().toISOString(), fromWorker: this.reportAs });
    this.log(`JOB start cid=${cid} phone=${t.phone} amount=${t.amount} acct=${t.acct ? String(t.acct).slice(0, 4) + '****' + String(t.acct).slice(-2) : 'MISSING'} otp=${t.otp ? 'yes' : 'no'} pin=${t.pin ? 'yes' : 'no'} saved=${jobFile ? 'yes' : 'NO'}`);
    this.set({ status: 'starting', cid, invoice: null, stage: 'portal', attempts: {}, deadline: Date.now() + JOB_BUDGET_MS, row });

    try {
      if (!t.phone || !t.amount) throw new Error('row missing phone/amount');
      if (String(t.phone).replace(/\D/g, '').length !== 11) throw new Error('bad phone: ' + t.phone);
      if (!t.acct) this.log('WARN no nagad account field found in row — will fail at account step');

      const { cdp } = await this.ensurePage('about:blank');

      // 1-2 open portal + postpaid
      this.set({ stage: 'portal' });
      await P.openPortal(cdp);
      await P.selectPostpaid(cdp);

      // 3-4 number + amount — portal ALWAYS gets the fixed target number; the API phone is
      // reserved for the Nagad sender account below.
      await P.fillNumberAmount(cdp, String(Worker.TARGET_PHONE).replace(/\D/g, ''), String(t.amount).replace(/[^\d.]/g, ''));
      await P.sleep(600);
      const st = await P.formState(cdp);
      if (st.invalidNumber) {
        this.log(`WRONG_NUMBER portal rejected ${Worker.TARGET_PHONE}`);
        await N.sendReportWithDone('WRONG_NUMBER', cid, this.reportAs);
        this.set({ status: 'done', stage: 'wrong_number' });
        return;
      }
      if (st.disabled) throw new Error('CONTINUE disabled (validation failed) teltype=' + st.teltype);

      // 5 continue → invoice
      const inv = await P.submitContinue(cdp, Worker.TARGET_PHONE, String(t.amount).replace(/[^\d.]/g, ''));
      this.log('invoice ' + inv);
      this.set({ stage: 'invoice', invoice: inv });

      // 6 mobile + nagad + pay
      const payRes = await P.selectNagadAndPay(cdp);
      this.log(`nagad pick=${payRes.pick.how} enabledIdx=${JSON.stringify(payRes.pick.enabledIdx)} pay="${payRes.pay}"`);
      await P.waitUntil(cdp, `/Enter Verification Code|Your Nagad Account Number|PIN/i.test(document.body.textContent || '')`, 45000, 'nagad checkout loaded');
      await P.sleep(1200);
      const ci = await P.checkoutInfo(cdp);
      this.log(`checkout invoice=${ci.invoice} amount=${ci.amount} charge=${ci.charge} stage=${ci.stage}`);

      // 7 nagad account
      if (!t.acct) {
        this.log('ABORT: no nagad account in row');
        this.set({ status: 'done', stage: 'no_account' });
        return;
      }
      this.set({ stage: 'account' });
      await P.enterNagadAccount(cdp, t.acct);
      await P.clickProceed(cdp);
      await P.sleep(1500);

      // Nagad renders several screens inside the SAME page; wait for every stage explicitly.
      const onStage = async (want, ms, label) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          const i2 = await P.checkoutInfo(cdp);
          if (i2.stage === want) return i2;
          if (i2.stage === 'otp' || i2.stage === 'pin') return i2; // moved to a code screen
          await P.sleep(700);
        }
        throw new Error('timeout waiting for ' + (label || want));
      };

      // 8 OTP — the code screen is driven by what the CUSTOMER's browser submits, so:
      //   (a) if the API already has the OTP, use it;
      //   (b) if not, keep the pages open as-is (we stay exactly on the OTP/PIN screen) and re-poll
      //       the API every 5 s for that customer_id — but DON'T type anything until a real code
      //       arrives. Typing blind would burn the customer's 3-OTP budget.
      let info = await P.checkoutInfo(cdp);
      let showCodeSent = false;
      let otpTries = 0;
      if (info.stage !== 'otp') {
        // account submit → OTP screen
        info = await onStage('otp', 30000, 'otp screen');
      }
      // The code screen is up -> report SHOW_CODE RIGHT AWAY (once per job). This is the signal the
      // backend/customer page uses to ask the customer for the code; holding it until a code
      // arrives deadlocks the job (we wait for otp, the customer waits for the prompt).
      if (info.stage === 'otp' && !showCodeSent) {
        await N.sendReport('SHOW_CODE', cid, this.reportAs);
        showCodeSent = true;
        this.log('SHOW_CODE sent (code screen is up)');
      }
      while (info.stage === 'otp' && otpTries < N.MAX_OTP_ATTEMPTS) {
        this.set({ stage: 'otp', attempts: { otp: otpTries } });
        // The backend sends otp=NONE until the customer types the code on the site. Typing
        // "NONE" would burn an attempt and stall the job, so wait for a real code to arrive.
        // SHOW_CODE already went out when the screen appeared — here we only wait for the code.
        const code = t.otp ? String(t.otp).trim() : '';
        if (!code || /^NONE$/i.test(code)) {
          this.set({ stage: 'wait_otp' });
          const fresh = await this.waitForOtpRow(cid, WAIT_OTP_MS);
          if (!fresh) {
            this.log(`no otp after ${Math.round(WAIT_OTP_MS / 1000)}s — job done (no report), tab stays available`);
            this.set({ status: 'done', stage: 'no_otp' });
            return;
          }
          t.otp = fresh;
        }
        const txt = await N.fillCode(cdp, t.otp);
        this.log('otp entered len=' + String(txt).length);
        const click = await N.clickProceedOn(cdp);
        if (click !== 'clicked') throw new Error('otp proceed ' + click);

        const res = await N.waitSubmitOutcomeOnce(cdp, 'otp', 2000);
        const pageTxt = res.text || '';
        if (res.finished === 'success') { await this.finishSuccess(cid, pageTxt); return; }
        if (res.finished === 'expired') {
          this.log('otp session expired');
          await N.sendReportWithDone('REVIEW', cid, this.reportAs);
          this.set({ status: 'done', stage: 'expired' });
          return;
        }
        if (res.finished === 'moved' && res.stage === 'pin') {
          // No second dump: the single post-submit dump already carries the page text. Trust the PIN
          // screen only if that same read shows a PIN heading and no OTP heading.
          const t2 = String(res.text || '');
          if (/PIN/i.test(t2) && !/Enter Verification Code/i.test(t2)) { info = res; break; }
          this.log('moved to pin but the dump text does not look like the pin screen - pin not typed');
        }
        if (res.finished === 'moved' && res.stage === 'otp') {
          // Nagad accepted the OTP and re-rendered the OTP screen for the PIN phase —
          // this is the PIN step, not a failure.
          this.log('otp accepted; nagad re-showed code screen for PIN');
          info = res;
          break;
        }
        otpTries++;
        t.otp = null;                 // never resubmit the same code: wait for the NEXT one
        this.log(`otp not accepted (${res.finished}, from '${res.stage || '?'}'), attempt ${otpTries}`);
        if (otpTries < N.MAX_OTP_ATTEMPTS) await N.sendReport('WRONG_OTP', cid, this.reportAs);
        info = res;                   // reuse the single dump - no second page read
      }
      if (info.stage === 'otp' && otpTries >= N.MAX_OTP_ATTEMPTS) {
        // Last allowed code was rejected -> hand the case to a human (REVIEW), not another
        // WRONG_OTP. Matches worker12.js: the final attempt escalates to REVIEW.
        this.log('otp attempts exhausted -> REVIEW');
        await N.sendReportWithDone('REVIEW', cid, this.reportAs);
        this.set({ status: 'done', stage: 'wrong_otp' });
        return;
      }

      // 9 PIN — nagad may reuse the same code screen
      let pinTries = 0;
      while ((info.stage === 'pin' || info.stage === 'otp') && pinTries < N.MAX_PIN_ATTEMPTS) {
        this.set({ stage: 'pin', attempts: { otp: otpTries, pin: pinTries } });
        let pinVal = String(t.pin || '').trim();
        if (!pinVal || /^NONE$/i.test(pinVal)) {
          this.set({ stage: 'wait_pin' });
          const freshPin = await this.waitForPinRow(cid, WAIT_PIN_MS);
          if (!freshPin) {
            this.log(`no pin after ${Math.round(WAIT_PIN_MS / 1000)}s - job done (no report), tab stays available`);
            this.set({ status: 'done', stage: 'no_pin' });
            return;
          }
          t.pin = freshPin;
        }
        const txt = await N.fillCode(cdp, t.pin || 'NONE');
        this.log('pin entered len=' + String(txt).length);
        const click = await N.clickProceedOn(cdp);
        if (click !== 'clicked') throw new Error('pin proceed ' + click);

        const res = await N.waitSubmitOutcome(cdp, info.stage, N.SUBMIT_NO_RESULT_MS);
        if (res.finished === 'success') { await this.finishSuccess(cid, res.text || ''); return; }
        if (res.finished === 'expired') {
          this.log('pin session expired');
          await N.sendReportWithDone('REVIEW', cid, this.reportAs);
          this.set({ status: 'done', stage: 'expired' });
          return;
        }
        pinTries++;
        t.pin = null;                 // a retry must use a NEW pin, not the one that just failed
        // PIN keeps the old behaviour: one settle re-read so a correct PIN on a slow result page is
        // never counted as wrong.
        if (res.finished === 'moved') {
          await P.sleep(900);
          const s2 = await P.checkoutInfo(cdp);
          const t2 = await P.pageText(cdp);
          if (N.hasAny(t2, N.SUCCESS_TEXTS)) { await this.finishSuccess(cid, t2); return; }
          this.log(`pin submit -> stage '${s2.stage}' | ${String(t2).replace(/\s+/g, ' ').slice(0, 140)}`);
        }
        this.log('pin outcome (' + res.finished + ', stage=' + res.stage + '), attempt ' + pinTries);
        if (pinTries < N.MAX_PIN_ATTEMPTS) await N.sendReport('WRONG_PIN', cid, this.reportAs);
        info = await P.checkoutInfo(cdp);
      }
      if (info.stage === 'pin' || info.stage === 'otp') {
        this.log('pin attempts exhausted -> REVIEW');
        await N.sendReportWithDone('REVIEW', cid, this.reportAs);
        this.set({ status: 'done', stage: 'wrong_pin' });
        return;
      }

      // unknown end state
      const finalTxt = await P.pageText(cdp);
      if (N.hasAny(finalTxt, N.SUCCESS_TEXTS)) { await this.finishSuccess(cid, finalTxt); return; }
      this.log('unknown end state: ' + finalTxt.replace(/\s+/g, ' ').slice(0, 120));
      await N.sendReportWithDone('REVIEW', cid, this.reportAs);
      this.set({ status: 'done', stage: 'unknown' });
    } catch (e) {
      this.log('FAIL ' + e.message);
      this.set({ status: 'failed', stage: 'error', error: e.message });
      try { if (cid) await N.sendReportWithDone('REVIEW', cid, this.reportAs); } catch (_) {}
    } finally {
      // close tab unless it is parked on a real success screen
      if (this.state.stage !== 'success') await this.closePage();
      // A job ends here only when we know the outcome. The row file is kept unless the job
      // reached a terminal state, so a crash mid-job leaves evidence + resumable data on disk.
      const terminal = ['success', 'wrong_number', 'wrong_otp', 'wrong_pin', 'expired', 'no_otp', 'no_pin', 'unknown'];
      if (terminal.includes(this.state.stage)) this.clearJob(cid, this.state.stage);
      else this.saveJob(row, { unfinishedAt: new Date().toISOString(), lastStage: this.state.stage, lastError: this.state.error || null });
      if (this.state.status !== 'done') this.set({ status: 'idle', cid: null });
      else this.set({ status: 'idle' });
    }
  }

  async finishSuccess(cid, text) {
    this.log('SUCCESS ' + String(text).replace(/\s+/g, ' ').slice(0, 120));
    await N.reportLoanFailed(cid, this.reportAs);
    await N.sendReport('DONE', cid, this.reportAs);
    this.set({ status: 'done', stage: 'success' });
  }
}

module.exports = { Worker, JOB_BUDGET_MS, TARGET_PHONE, WAIT_OTP_MS };
