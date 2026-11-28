// Read-only: dump the live nagad tab text so the stage detector can be built on real markup.
const cdp = require('./lib/cdp');

const id = process.argv[2];

(async () => {
  const pg = await cdp.attach(id);
  const url = await pg.evaluate('location.href', { timeoutMs: 8000 });
  const txt = await pg.evaluate("(document.body.innerText || '')", { timeoutMs: 12000 });
  const boxes = await pg.evaluate("document.querySelectorAll('input[type=number][maxlength=\"1\"]').length", { timeoutMs: 8000 });
  const btns = await pg.evaluate("[...document.querySelectorAll('button')].map(function(b){return (b.innerText||'').trim()}).join(' | ')", { timeoutMs: 8000 });
  const heads = await pg.evaluate("[...document.querySelectorAll('h1,h2,h3,h4,label,p')].map(function(b){return (b.innerText||'').trim()}).filter(function(t){return t}).slice(0,25).join(' ~ ')", { timeoutMs: 8000 });
  console.log('URL:', url);
  console.log('boxes:', boxes);
  console.log('buttons:', btns);
  console.log('heads:', heads.slice(0, 500));
  console.log('TEXT:', String(txt).replace(/\s+/g, ' ').slice(0, 900));
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
