// Snapshot CSFloat prices for every item in the page's cases.
// CSFloat doesn't allow browser requests from other sites, so this runs in
// GitHub Actions and publishes prices.json to the `prices` branch.
//   min[name]   = lowest current listing (cents), from the public price list
//   sales[name] = { t: unix time, s: [[float, price cents, paint index], ...] } recent sales of gold items
//
// The sales endpoint allows about 500 requests per IP every few hours. When that
// quota is used up, the run stops asking and publishes what it has: the price
// list is always fresh and the sales catch up over the next runs.
import fs from 'node:fs';

const NAMES = JSON.parse(fs.readFileSync(new URL('../names.json', import.meta.url), 'utf8'));
const PER_RUN = Number(process.env.PER_RUN || 400);
// Stop starting new requests after this long, so the job never hits its timeout and loses everything
const BUDGET_MS = Number(process.env.BUDGET_MIN || 12) * 60_000;
const started = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const UA = { 'user-agent': 'poland-practice-map price snapshot' };
const get = (url, ms = 20_000) => fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });

let prev = {};
try { prev = JSON.parse(fs.readFileSync(process.env.PREV || 'prev.json', 'utf8')); } catch {}

const min = {};
try {
  const list = await (await get('https://csfloat.com/api/v1/listings/price-list', 60_000)).json();
  const want = new Set(NAMES.all);
  for (const p of list) if (want.has(p.market_hash_name)) min[p.market_hash_name] = p.min_price;
} catch (e) { console.log(`price list failed: ${e.message}`); }
if (!Object.keys(min).length) { console.log('::error::No price list from CSFloat; keeping the previous snapshot.'); process.exit(1); }
console.log(`price list: ${Object.keys(min).length} names`);

// Refresh the stalest gold items first; the rest keep their previous sales.
const sales = prev.sales || {};
const queue = NAMES.gold.slice().sort((a, b) => (sales[a]?.t || 0) - (sales[b]?.t || 0)).slice(0, PER_RUN);
let ok = 0, fail = 0, stop = '', streak = 0;
const why = {}; // failure reasons, e.g. { 429: 30, timeout: 2 }
const note = k => { why[k] = (why[k] || 0) + 1; };
async function refresh(name) {
  for (let attempt = 0; attempt < 3 && !stop; attempt++) {
    let r;
    try { r = await get(`https://csfloat.com/api/v1/history/${encodeURIComponent(name)}/sales`); }
    catch (e) { note(e.name === 'TimeoutError' ? 'timeout' : 'network'); await sleep(2000); continue; }
    const left = Number(r.headers.get('x-ratelimit-remaining')), reset = Number(r.headers.get('x-ratelimit-reset'));
    if (r.status === 429) {
      note(429);
      const wait = reset ? reset * 1000 - Date.now() : 10_000;
      if (wait > 60_000) { stop = `rate limited until ${new Date(reset * 1000).toISOString()}`; return; }
      await sleep(Math.max(wait, 2000)); continue;
    }
    if (!r.ok) { note(r.status); break; }
    try {
      const j = await r.json();
      sales[name] = { t: Math.floor(Date.now() / 1000), s: j.slice(0, 30).map(x => [+x.item.float_value.toFixed(5), x.price, x.item.paint_index || 0]) };
    } catch { note('bad json'); break; }
    streak = 0;
    if (++ok % 50 === 0) console.log(`sales refreshed ${ok} · ${((Date.now() - started) / 60_000).toFixed(1)} min`);
    if (left <= 3) stop = `rate limit quota used up (resets ${new Date(reset * 1000).toISOString()})`;
    return;
  }
  if (stop) return;
  fail++;
  // CSFloat sometimes rate-limits without saying when it resets; don't keep knocking for the whole budget
  if (++streak >= 10) stop = '10 items failed in a row';
}
await Promise.all(Array.from({ length: 3 }, async () => {
  while (queue.length && !stop) {
    if (Date.now() - started > BUDGET_MS) { stop = 'time budget reached'; break; }
    await refresh(queue.shift());
    await sleep(150);
  }
}));

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync('out/prices.json', JSON.stringify({ updated: new Date().toISOString(), min, sales }));
const fresh = Object.values(sales).filter(v => Date.now() / 1000 - v.t < 86_400).length;
console.log(`sales refreshed ${ok}, failed ${fail}${stop ? ` · stopped early: ${stop}` : ''} · ${Object.keys(sales).length} gold names stored, ${fresh} from the last 24 h`);
if (Object.keys(why).length) console.log(`failure reasons: ${JSON.stringify(why)}`);
if (ok === 0 && fail > 0) console.log('::warning::Every sales request failed; publishing the price list with the previous sales.');
