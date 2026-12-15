#!/usr/bin/env node
/*
 * Stricter-rules test. A short list of variants, fixed in advance (so we are not hunting for a lucky
 * setting), each run on the first half and the second half of the history. Spreads are ignored:
 * instead each row shows the "break-even spread", the most spread (in basis points, 1 bp = 0.01% of
 * price) the setting could pay before it stops making money. Compare it with your broker's real spread.
 *
 *   node sweep.js                 Bitcoin, 5 years, 15m
 *   node sweep.js --symbols Gold  another market (needs CSV history to be meaningful)
 */
const fs = require('fs');
const path = require('path');
const E = require('./engine.js');
const DAY = 86400e3;
const TF_MS = { '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': DAY, '1w': 7 * DAY };
const YEARS = parseFloat((process.argv.includes('--years') ? process.argv[process.argv.indexOf('--years') + 1] : '5'));

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const names = (opt('symbols', 'Bitcoin')).split(',');
const tf = opt('tf', '15m');

// ---------- data (same loader as backtest.js) ----------
function parseT(s) {
  s = String(s).trim().replace(/^"|"$/g, '');
  if (/^\d+(\.\d+)?$/.test(s)) { const n = parseFloat(s); return n < 1e11 ? n * 1000 : n; }
  s = s.replace(/^(\d{4})\.(\d{2})\.(\d{2})/, '$1-$2-$3').replace(/^(\d{4})\/(\d{2})\/(\d{2})/, '$1-$2-$3');
  if (/^\d{4}-\d{2}-\d{2}\s+\d/.test(s)) s = s.replace(/\s+/, 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s += 'Z';
  return Date.parse(s);
}
function parseCSV(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const delims = [',', ';', '\t'].sort((a, b) => lines[0].split(b).length - lines[0].split(a).length);
  const d = delims[0];
  const head = lines[0].split(d).map((s) => s.trim().replace(/^"|"$/g, '').replace(/[<>]/g, '').toLowerCase());
  const hasHeader = head.some((s) => /^(open|high|low|close|o|h|l|c)$/.test(s));
  let ti = 0, di = -1, oi = 1, hi = 2, li = 3, ci = 4;
  if (hasHeader) {
    const find = (re) => head.findIndex((s) => re.test(s));
    oi = find(/^(open|o)$/); hi = find(/^(high|h)$/); li = find(/^(low|l)$/); ci = find(/^(close|c)$/);
    const dateCol = find(/^date$/), timeCol = find(/^time$/);
    if (dateCol >= 0 && timeCol >= 0) { di = dateCol; ti = timeCol; } else ti = find(/time|date|stamp/);
    if (ti < 0 || oi < 0 || hi < 0 || li < 0 || ci < 0) throw new Error('missing columns');
  }
  const out = [];
  for (let k = hasHeader ? 1 : 0; k < lines.length; k++) {
    const f = lines[k].split(d);
    const t = di >= 0 ? parseT(f[di] + ' ' + f[ti]) : parseT(f[ti]);
    const o = parseFloat(f[oi]), h = parseFloat(f[hi]), l = parseFloat(f[li]), c = parseFloat(f[ci]);
    if ([t, o, h, l, c].some(isNaN)) continue;
    out.push({ t, o, h, l, c });
  }
  return out.sort((a, b) => a.t - b.t);
}

async function getJSON(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 liquidity-alerts' } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}
async function fetchBinance(symbol, tf, years) {
  const iv = { '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1d', '1w': '1w' }[tf];
  let start = Date.now() - years * 365.25 * DAY;
  const out = [];
  for (let guard = 0; guard < 400; guard++) {
    const rows = await getJSON('https://data-api.binance.vision/api/v3/klines?symbol=' + symbol + '&interval=' + iv + '&startTime=' + Math.floor(start) + '&limit=1000');
    if (!rows.length) break;
    for (const k of rows) out.push({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4] });
    start = rows[rows.length - 1][0] + 1;
    if (rows.length < 1000) break;
  }
  return out;
}
const csvPath = (sym, t) => path.join(__dirname, 'data', sym.name + '_' + t + '.csv');
async function load(sym, t) {
  if (fs.existsSync(csvPath(sym, t))) return { cs: parseCSV(fs.readFileSync(csvPath(sym, t), 'utf8')), src: 'CSV' };
  if (!sym.binance) throw new Error('needs a CSV in data/ (only Bitcoin has free long history)');
  return { cs: await fetchBinance(sym.binance, t, YEARS), src: 'Binance' };
}

// Fixed in advance. Do not add to this list after seeing results.
const VARIANTS = [
  ['Current rules', {}],
  ['Bigger swings (3 ATR)', { swingATR: 3 }],
  ['Bigger swings (4 ATR)', { swingATR: 4 }],
  ['Bigger zones (2 ATR)', { minZoneATR: 2 }],
  ['Bigger zones (3 ATR)', { minZoneATR: 3 }],
  ['Reversal needs 2R', { minRR: 2 }],
  ['Reversal needs 3R', { minRR: 3 }],
  ['Zones last 200 candles', { zoneMaxAge: 200 }],
  ['Engulf only, no wick entry', { zoneWickEntry: false }],
  ['Continuation target 5R', { contRR: 5 }],
  ['Swings 3 ATR + 2R', { swingATR: 3, minRR: 2 }],
  ['Swings 3 ATR + zones 2 ATR + 2R', { swingATR: 3, minZoneATR: 2, minRR: 2 }],
  // your new management rules (break-even in points per market, see config.json breakEvenPoints)
  ['NEW: break-even only', { useBE: true }],
  ['NEW: untouched FVG/swing target only', { targetMode: 'untouched' }],
  ['NEW: break-even + untouched target', { useBE: true, targetMode: 'untouched' }],
  ['NEW: both + swings 3 ATR', { useBE: true, targetMode: 'untouched', swingATR: 3 }],
];
const MODELS = [['M1', 'Reversal'], ['M2', 'Continuation'], ['M3', 'Previous day']];

function agg(ts) {
  if (!ts.length) return null;
  let r = 0, inv = 0, w = 0;
  for (const x of ts) { r += x.r; inv += 1 / x.riskPct; if (x.win) w++; }
  return { n: ts.length, win: w / ts.length, avg: r / ts.length, be: r / inv * 1e4 };
}
const cell = (a) => (a ? a.n + ' trades, ' + (a.win * 100).toFixed(0) + '% win, ' + (a.avg >= 0 ? '+' : '') + a.avg.toFixed(2) + 'R' + (a.n < 30 ? ' *' : '') : '-');
const beCell = (a) => (a ? (a.be >= 0 ? '+' : '') + a.be.toFixed(1) + ' bp' : '-');

(async () => {
  const L = ['# Stricter-rules test', '',
    'Each setting was fixed before the run. Gross results, no spread. "Break-even spread" is the most spread per trade the setting could pay (basis points of price; 1 bp = 0.01%) before the average trade turns negative. A negative number means it loses even with zero spread. A trade stopped at break-even counts as 0R and not as a win. A * means under 30 trades, so ignore the row. Only a setting that is positive in BOTH halves is worth a second look.', ''];
  for (const name of names) {
    const sym = config.symbols.find((s) => s.name === name);
    if (!sym) { L.push('Unknown market ' + name); continue; }
    process.stderr.write('Loading ' + name + ' ' + tf + ' ... ');
    const got = await load(sym, tf);
    let cs = got.cs;
    while (cs.length && cs[cs.length - 1].t + TF_MS[tf] > Date.now()) cs.pop();
    const years = (cs[cs.length - 1].t - cs[0].t) / (365.25 * DAY);
    process.stderr.write(cs.length + ' candles, ' + years.toFixed(1) + ' years (' + got.src + ')\n');
    const mid = (cs[0].t + cs[cs.length - 1].t) / 2;
    L.push('## ' + name + ' ' + tf + ' (' + got.src + ', ' + years.toFixed(1) + ' years, ' + cs.length + ' candles)', '');
    const acct = [];
    L.push('| Setting | Model | First half (training) | Second half (test) | Break-even spread, 1st | Break-even spread, 2nd |', '|---|---|---|---|---|---|');
    for (const [vname, over] of VARIANTS) {
      const ov = Object.assign({}, over);
      if (ov.useBE) { ov.breakEvenPts = (config.breakEvenPoints && config.breakEvenPoints[name]) || 0; delete ov.useBE; }
      const res = E.analyze(cs, Object.assign({}, config.engine, ov));
      const trades = [];
      for (const s of res.signals) {
        if (s.outcome.result === 'open') continue;
        const win = s.outcome.result === 'win';
        trades.push({ exitT: cs[s.outcome.exitIdx].t, model: s.model, half: s.t < mid ? 1 : 2, win, r: s.outcome.r, riskPct: s.risk / s.entry });
      }
      {
        let eq = 10000, pk = eq, dd = 0;
        for (const x of trades.slice().sort((p, q) => p.exitT - q.exitT)) {
          const rp = (x.model === 'M2' ? config.account.riskPctContinuation : config.account.riskPctReversal) / 100;
          eq = Math.max(0, eq * (1 + rp * x.r)); pk = Math.max(pk, eq); dd = Math.max(dd, (pk - eq) / pk);
        }
        acct.push('| ' + vname + ' | ' + eq.toFixed(0) + ' | ' + ((eq / 10000 - 1) * 100).toFixed(0) + '% | -' + (dd * 100).toFixed(0) + '% |');
      }
      const groups = [['All', trades]].concat(MODELS.map(([k, n]) => [n, trades.filter((t) => t.model === k)]));
      for (const [gname, ts] of groups) {
        const a = agg(ts.filter((t) => t.half === 1)), b = agg(ts.filter((t) => t.half === 2));
        const mark = a && b && a.n >= 30 && b.n >= 30 && a.avg > 0 && b.avg > 0 ? ' ✅' : '';
        L.push('| ' + (gname === 'All' ? '**' + vname + '**' : '') + ' | ' + gname + mark + ' | ' + cell(a) + ' | ' + cell(b) + ' | ' + beCell(a) + ' | ' + beCell(b) + ' |');
      }
    }
    L.push('', '### Account at ' + config.account.riskPctReversal + '% risk per trade, no spread, all models, whole period (starting 10,000)', '| Setting | Ending balance | Return | Worst drop from a peak |', '|---|---|---|---|', acct.join('\n'), '');
  }
  L.push('A ✅ means positive in both halves with at least 30 trades each. Sixteen settings are tested, so one or two ✅ by pure luck would not be surprising. Treat any ✅ as a lead to confirm on fresh data, not a result.');
  const text = L.join('\n') + '\n';
  fs.writeFileSync(path.join(__dirname, 'sweep-report.md'), text);
  console.log(text);
})().catch((e) => { console.error(e); process.exit(1); });
