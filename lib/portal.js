// portal.js — PortPos recharge form + payment page + Nagad checkout DOM automation.
// All step functions take a CDP connection and return plain JS data.
'use strict';

const PORTAL = 'https://gp.portpos.com/';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// React-safe input fill (works for the controlled inputs on portpos / mynagad).
const REACT_SET = `(el, v) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  el.focus();
  setter.call(el, '');
  setter.call(el, String(v));
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.blur();
}`;

// Poll a JS predicate until true. `navOk: true` survives a navigation: while the page is
// swapping documents, `Runtime.evaluate` throws "Cannot find context" — that is expected, not a
// failure, so we just retry instead of bubbling the error up.
async function waitFor(cdp, expr, timeoutMs, label, opts = {}) {
  const end = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < end) {
    try { if (await cdp.evaluate(expr, { timeoutMs: 15000 })) return true; }
    catch (e) {
      if (opts.navOk) { await sleep(300); continue; }
      lastErr = e;
    }
    await sleep(300);
  }
  throw new Error('timeout waiting for ' + (label || expr) + (lastErr ? ' :: ' + lastErr.message : ''));
}

// Poll a JS predicate until it is TRUE (used for stage changes that assert nothing).
// Throws on timeout — same contract as waitFor, but reads better for condition checks.
async function waitUntil(cdp, expr, timeoutMs, label) {
  try { return await waitFor(cdp, expr, timeoutMs, label); }
  catch (e) { throw new Error('condition not met: ' + (label || expr)); }
}

async function openPortal(cdp) {
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url: PORTAL });
  await waitFor(cdp, `!!document.querySelector('input[name=mobileNumber]')`, 30000, 'portal form');
}

// Step 2 — ALWAYS postpaid (user rule).
async function selectPostpaid(cdp) {
  const ok = await cdp.evaluate(`(() => {
    const r = document.querySelector('input#postpaid') ||
              [...document.querySelectorAll('input[type=radio]')].find(e => /post/i.test(e.id + ' ' + (e.value || '') + ' ' + (e.name || '')));
    if (!r) return 'no-radio';
    if (!r.checked) r.click();
    return r.checked ? 'checked' : 'not-checked';
  })()`, { timeoutMs: 15000 });
  if (ok !== 'checked') throw new Error('postpaid select failed: ' + ok);
  return true;
}

// Step 3+4 — number + amount, verify portal validation state.
// Step 3-4 — number + amount. The CONTINUE button is React-driven: setting the value is not
// enough, the component has to see the keystrokes. So: native value setter + input/change/keyup,
// then focus + blur, then real key input through CDP if the button is still disabled.
async function fillNumberAmount(cdp, phone, amount) {
  // The amount is BOTH a text box (#amount) and a range slider (input[name=amount][type=range]).
  // The form re-reads the slider on submit, so the slider MUST be moved too — otherwise the
  // invoice is created for the default (30) no matter what the text box shows.
  const fill = () => cdp.evaluate(`(() => {
    const setVal = ${REACT_SET};
    const m = document.querySelector('input[name=mobileNumber]');
    if (!m) return { ok: false, why: 'no mobile input' };
    setVal(m, ${JSON.stringify(String(phone))});
    m.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

    const a = document.querySelector('#amount');
    if (a) { setVal(a, ${JSON.stringify(String(amount))}); a.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true })); }
    const rng = [...document.querySelectorAll('input[name=amount]')].find(e => e.type === 'range');
    if (rng) {
      const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      desc.set.call(rng, ${JSON.stringify(String(amount))});
      rng.dispatchEvent(new Event('input', { bubbles: true }));
      rng.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { ok: true, mobile: m.value, amount: a ? a.value : null, slider: rng ? rng.value : null };
  })()`, { timeoutMs: 15000 });

  const r = await fill();
  if (!r.ok) return r;

  // give React a beat, then check the button
  const continueEnabled = () => cdp.evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => /CONTINUE/i.test(x.innerText));
    return b ? !b.disabled : false;
  })()`, { timeoutMs: 15000 });

  await sleep(800);
  if (await continueEnabled()) return r;

  // real keystrokes: focus the field and type the number through CDP
  try {
    const box = await cdp.evaluate(`(() => {
      const m = document.querySelector('input[name=mobileNumber]');
      if (!m) return null;
      m.focus(); m.select();
      const b = m.getBoundingClientRect();
      return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
    })()`, { timeoutMs: 15000 });
    if (box) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
      for (const ch of String(phone)) {
        await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: ch, unmodifiedText: ch });
      }
      // blur so React commits
      await cdp.evaluate(`document.querySelector('input[name=mobileNumber]')?.blur()`, { timeoutMs: 10000 }).catch(() => {});
      await sleep(600);
    }
  } catch (e) { /* fall through to the retry loop */ }

  for (let i = 0; i < 6; i++) {
    if (await continueEnabled()) break;
    await sleep(500);
  }
  return r;
}

async function formState(cdp) {
  return cdp.evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => /CONTINUE/i.test(x.innerText));
    // Only real validation errors count. A plain /Invalid mobile number/ over the whole body
    // matched the help text that is always in the DOM (online recharge mention), which made
    // every job report WRONG_NUMBER before it even left the form.
    const errs = [...document.querySelectorAll('.invalid-feedback, .error, .text-danger, .alert-danger, [class*=error]')]
      .filter(e => e.offsetParent !== null)
      .map(e => (e.innerText || '').trim())
      .filter(Boolean);
    return {
      disabled: b ? b.disabled : null,
      errors: errs,
      invalidNumber: errs.some(t => /invalid mobile number|enter a valid|invalid number/i.test(t)),
      teltype: [...document.querySelectorAll('input[type=radio]')].filter(e => e.checked).map(e => e.id)[0] || null,
      mobile: document.querySelector('input[name=mobileNumber]')?.value ?? null,
      amount: document.querySelector('#amount')?.value ?? null,
      url: location.href,
    };
  })()`, { timeoutMs: 15000 });
}

// Step 5 — CONTINUE → invoice page (wait for the payment SPA to actually render).
async function submitContinue(cdp, phone = null, wanted = null) {
  // The amount can drift: the page writes its own default (30) over the value we set
  // when the range slider re-inits. Check it BEFORE the click; if it is wrong, fix it first.
  if (wanted != null) {
    let got = await cdp.evaluate(`document.querySelector('#amount')?.value ?? null`, { timeoutMs: 8000 }).catch(() => null);
    for (let i = 0; i < 6 && String(got) !== String(wanted); i++) {
      if (phone) await fillNumberAmount(cdp, phone, wanted);
      await sleep(700);
      got = await cdp.evaluate(`document.querySelector('#amount')?.value ?? null`, { timeoutMs: 8000 }).catch(() => null);
    }
    console.log(`   amount check: wanted=${wanted} got=${got}`);
    if (String(got) !== String(wanted)) throw new Error(`amount mismatch: wanted ${wanted} got ${got}`);
  }

  const r = await cdp.evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => /CONTINUE/i.test(x.innerText));
    if (!b) return 'no-btn';
    if (b.disabled) return 'disabled';
    b.click();
    return 'clicked';
  })()`, { timeoutMs: 15000 });
  if (r !== 'clicked') throw new Error('CONTINUE ' + r);

  await waitFor(cdp, `/payment\\.portpos\\.com\\/v2\\/invoice\\//.test(location.href)`, 30000, 'invoice url');
  await waitFor(cdp, `!!document.querySelector('li.nav-item')`, 30000, 'payment tabs rendered');
  const url = await cdp.evaluate(`location.href`, { timeoutMs: 15000 });
  // and confirm the invoice really is for the amount we asked for
  if (wanted != null) {
    const seen = await cdp.evaluate(`(document.body.innerText||'').match(/BDT\\s*([\\d,\\.]+)/) && (document.body.innerText||'').match(/BDT\\s*([\\d,\\.]+)/)[1]`, { timeoutMs: 15000 }).catch(() => null);
    if (seen && Number(String(seen).replace(/,/g, '')) !== Number(wanted)) {
      throw new Error(`invoice amount ${seen} != ${wanted}`);
    }
  }
  return url;
}

// Step 6 — Mobile tab → Nagad box → PAY. Only ever touches the VISIBLE pane
// (the hidden Cards pane also holds a disabled "PAY BDT ..." button).
async function selectNagadAndPay(cdp) {
  await waitFor(cdp, `!!document.querySelector('li.nav-item')`, 25000, 'payment tabs');

  // The invoice page uses plain Bootstrap tabs: clicking the nav link does NOT switch panes here.
  // Flip the classes directly (active/inactive on the li, active/show on the pane) — this is what
  // the human click ends up doing anyway. The Mobile pane is .tab-pane index 1.
  const activateMobile = async () => cdp.evaluate(`(() => {
    const lis = [...document.querySelectorAll('li.nav-item')];
    const panes = [...document.querySelectorAll('.tab-pane')];
    const mi = lis.findIndex(e => /Mobile/i.test(e.textContent));
    if (mi < 0 || !panes[mi]) return 'no-mobile-tab';
    lis.forEach((li, i) => {
      const a = li.querySelector('a') || li;
      li.classList.toggle('active', i === mi);
      a.classList.toggle('active', i === mi);
      a.setAttribute('aria-selected', i === mi ? 'true' : 'false');
    });
    panes.forEach((p, i) => {
      p.classList.toggle('active', i === mi);
      p.classList.toggle('show', i === mi);
    });
    return panes[mi].offsetParent !== null ? 'visible' : 'still-hidden';
  })()`, { timeoutMs: 15000 });

  let act = null;
  for (let i = 0; i < 10; i++) {
    act = await activateMobile();
    if (act === 'visible') break;
    await sleep(600);
  }

  const pickNagad = async () => cdp.evaluate(`(() => {
    const pane = document.querySelectorAll('.tab-pane')[1];
    if (!pane || pane.offsetParent === null) return { how: 'mobile-pane-hidden' };
    const items = [...pane.querySelectorAll('.logo-item')];
    if (!items.length) return { how: 'no-logos' };
    const enabled = items.map((e, i) => ({ e, i })).filter(x => !/disabled-logo/.test(x.e.className));
    const nagadIdx = items.findIndex(e => /nagad/i.test(e.innerHTML) || /nagad/i.test(e.className));
    if (nagadIdx >= 0 && !/disabled-logo/.test(items[nagadIdx].className)) {
      items[nagadIdx].click();
      return { how: 'direct', nagadIdx, enabledIdx: enabled.map(x => x.i), total: items.length };
    }
    if (enabled.length === 1 && nagadIdx >= 0) {
      enabled[0].e.click();
      return { how: 'sibling', nagadIdx, enabledIdx: [enabled[0].i], total: items.length };
    }
    return { how: 'none', nagadIdx, enabledIdx: enabled.map(x => x.i), total: items.length };
  })()`, { timeoutMs: 15000 });

  let pick = null;
  for (let i = 0; i < 12; i++) {
    pick = await pickNagad();
    if (pick && (pick.how === 'direct' || pick.how === 'sibling')) break;
    await sleep(700);
  }
  await sleep(900);

  // Click PAY from the MOBILE pane only, and only once it is enabled (max ~12 s).
  let pay = null;
  for (let i = 0; i < 16; i++) {
    pay = await cdp.evaluate(`(() => {
      const pane = document.querySelectorAll('.tab-pane')[1];
      if (!pane || pane.offsetParent === null) return 'mobile-pane-hidden';
      const btn = [...pane.querySelectorAll('button')].find(x => /PAY/i.test(x.innerText));
      if (!btn) return 'no-pay';
      if (btn.disabled) return 'pay-disabled';
      btn.click();
      return btn.innerText.trim();
    })()`, { timeoutMs: 15000 });
    if (/^PAY/.test(String(pay))) break;
    await sleep(700);
  }
  if (!/^PAY/.test(String(pay))) throw new Error('pay button: ' + pay);

  await waitFor(cdp, `/payment\\.mynagad\\.com/.test(location.href)`,
    45000, 'nagad checkout', { navOk: true });
  return { pick, pay, url: await cdp.evaluate('location.href', { timeoutMs: 15000 }) };
}

// Nagad re-renders in place; a read can land mid-swap. Never throw from here — return '' and let
// the caller's wait loop try again.
async function pageText(cdp) {
  try {
    return await cdp.evaluate(
      `(document.body ? ((document.body.innerText || '') + '\\n' + (document.body.textContent || '')) : '')`,
      { timeoutMs: 15000 });
  } catch (e) { return ''; }
}

async function checkoutInfo(cdp) {
  // NOTE: text is read from the DOCUMENT (not from the returning expression) — Nagad's
  // checkout page keeps returning an empty body from some evaluates.
  // innerText = VISIBLE text only. textContent also contains the hidden screens Nagad keeps
  // mounted in the SPA (the PIN screen sits in the DOM while the OTP screen is on show), so using
  // it made the stage flip to 'pin' the moment "Enter Verification Code" flickered out during a
  // re-render - and the worker then typed the PIN into the OTP box.
  const txt = await cdp.evaluate(
    `(document.body.innerText || '')`,
    { timeoutMs: 15000 });
  const dig = await cdp.evaluate(
    `document.querySelectorAll('input[type=number][maxlength="1"]').length`,
    { timeoutMs: 15000 });
  const url = await cdp.evaluate('location.href', { timeoutMs: 15000 });
  const mInvoice = txt.match(/Invoice No:?\s*([A-Za-z0-9]+)/i);
  const mAmount = txt.match(/Total Amount:?\s*(?:BDT|৳)\s*([\d.,]+)/i);
  const mCharge = txt.match(/Charge:?\s*(?:BDT|৳)\s*([\d.,]+)/i);
  const hasAcct = /Your Nagad Account Number/i.test(txt);
  const hasOtp = /Enter Verification Code/i.test(txt);
  const hasPin = /(PIN|পিন)/i.test(txt) && !hasAcct && !hasOtp;
  return {
    url,
    invoice: mInvoice ? mInvoice[1] : null,
    amount: mAmount ? mAmount[1] : null,
    charge: mCharge ? mCharge[1] : null,
    merchant: /Portonics/i.test(txt) ? 'Portonics Limited' : null,
    digitBoxes: dig,
    text: txt.replace(/\s+/g, ' ').slice(0, 260),
    stage: hasOtp ? 'otp' : hasPin ? 'pin' : hasAcct ? 'account' : 'unknown',
  };
}

// Step 7 — 11 digit boxes ← nagad account number (real key events so the
// site's auto-advance handler runs; direct value-set as fallback).
async function enterNagadAccount(cdp, account) {
  const acct = String(account).replace(/\D/g, '');
  if (acct.length !== 11) throw new Error('nagad account must be 11 digits, got ' + acct);
  await waitFor(cdp, `document.querySelectorAll('input[type=number][maxlength="1"]').length >= 11`, 25000, '11 digit boxes');

  await cdp.evaluate(`(() => {
    const ins = [...document.querySelectorAll('input[type=number][maxlength="1"]')];
    ins[0].focus(); ins[0].click();
  })()`, { timeoutMs: 15000 });

  for (const d of acct) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: d, unmodifiedText: d, key: d });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: d });
    await sleep(80);
  }
  await sleep(300);

  let vals = await cdp.evaluate(`[...document.querySelectorAll('input[type=number][maxlength="1"]')].map(e=>e.value).join('')`, { timeoutMs: 15000 });
  if (vals !== acct) {
    await cdp.evaluate(`(() => {
      const setVal = ${REACT_SET};
      const ins = [...document.querySelectorAll('input[type=number][maxlength="1"]')];
      const a = ${JSON.stringify(acct)};
      ins.forEach((el, i) => setVal(el, a[i] || ''));
    })()`, { timeoutMs: 15000 });
    vals = await cdp.evaluate(`[...document.querySelectorAll('input[type=number][maxlength="1"]')].map(e=>e.value).join('')`, { timeoutMs: 15000 });
  }
  if (vals !== acct) throw new Error('digit entry mismatch: got ' + vals);
  return vals;
}

async function clickProceed(cdp) {
  const r = await cdp.evaluate(`(() => {
    const b = [...document.querySelectorAll('button, input[type=submit]')]
      .find(x => /^\\s*Proceed\\s*$/i.test((x.innerText || x.value || '')));
    if (!b) return 'no-proceed';
    if (b.disabled) return 'proceed-disabled';
    b.click();
    return 'clicked';
  })()`, { timeoutMs: 15000 });
  if (r !== 'clicked') throw new Error(r);
  return r;
}

async function pageText(cdp) {
  return cdp.evaluate(`document.body.innerText.slice(0, 4000)`, { timeoutMs: 15000 });
}

module.exports = {
  PORTAL, sleep, openPortal, waitFor, waitUntil, selectPostpaid, fillNumberAmount, formState,
  submitContinue, selectNagadAndPay, checkoutInfo, enterNagadAccount, clickProceed, pageText,
};
