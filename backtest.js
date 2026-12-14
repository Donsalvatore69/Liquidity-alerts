#!/usr/bin/env node
/*
 * Backtest your three models on years of real price history and write report.md.
 *
 *   node backtest.js                      5 years, all markets and timeframes
 *   node backtest.js --years 3
 *   node backtest.js --symbols Gold,Bitcoin --tfs 1h,4h
 *   node backtest.js --nocost             ignore spreads (gross results)
 *
 * Data, in this order for each market and timeframe:
 *   1. a CSV in the data/ folder named like  Gold_1h.csv  or  Dow Jones_4h.csv  (time,open,high,low,close)
 *   2. Bitcoin: Binance, paginated, so the full period is available on every timeframe
 *   3. Gold, Nasdaq, Dow Jones: Yahoo Finance futures. Yahoo only serves 2 years of 1h and
 *      60 days of 15m, so for longer intraday history drop in CSV files (broker or Dukascopy exports).
 *
 * Results are what the rules would have done on closed candles. Spread cost is subtracted from
 * every trade. Slippage, commission, swaps, volume profile and delta are not modelled.
 */
const fs = require('fs');
const path = require('path');
const E = require('./engine.js');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const YEARS = parseFloat(opt('years', '5'));
const ONLY_SYMS = opt('symbols', null) ? opt('symbols').split(',') : null;
const ONLY_TFS = opt('tfs', null) ? opt('tfs').split(',') : null;
const NOCOST = args.includes('--nocost');
const DAY = 86400e3;
const TF_MS = { '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': DAY, '1w': 7 * DAY };
const YAHOO = {
  '15m': { interval: '15m', range: '60d' },
  '1h': { interval: '60m', range: '730d' },
  '4h': { interval: '60m', range: '730d', resampleHours: 4 },
  '1d': { interval: '1d', range: '10y' },
  '1w': { interval: '1wk', range: '10y' },
};

// ---------- data ------------------------------------------------------------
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
const csvPath = (sym, tf) => path.join(__dirname, 'data', sym.name + '_' + tf + '.csv');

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
async function fetchYahoo(symbol, tf) {
  const p = YAHOO[tf];
  const j = await getJSON('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) + '?interval=' + p.interval + '&range=' + p.range + '&includePrePost=false');
  const r = j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.timestamp) throw new Error('no data');
  const q = r.indicators.quote[0];
  let cs = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.open[i] == null || q.high[i] == null || q.low[i] == null || q.close[i] == null) continue;
    cs.push({ t: r.timestamp[i] * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] });
  }
  return p.resampleHours ? E.resample(cs, p.resampleHours, 0) : cs;
}
async function load(sym, tf) {
  if (fs.existsSync(csvPath(sym, tf))) return { cs: parseCSV(fs.readFileSync(csvPath(sym, tf), 'utf8')), src: 'CSV' };
  if (tf === '4h' && fs.existsSync(csvPath(sym, '1h'))) {
    return { cs: E.resample(parseCSV(fs.readFileSync(csvPath(sym, '1h'), 'utf8')), 4, 0), src: 'CSV (1h resampled)' };
  }
  if (sym.binance) {
    try { return { cs: await fetchBinance(sym.binance, tf, YEARS), src: 'Binance' }; } catch (e) { if (!sym.yahoo) throw e; }
  }
  return { cs: await fetchYahoo(sym.yahoo, tf), src: 'Yahoo' };
}

// ---------- statistics --------------------------------------------------------
function stats(ts) {
  const n = ts.length;
  if (!n) return null;
  let wins = 0, gp = 0, gl = 0, tot = 0;
  for (const x of ts) {
    if (x.win) wins++;
    tot += x.r;
    if (x.r > 0) gp += x.r; else gl -= x.r;
  }
  let eq = 0, pk = 0, dd = 0;
  for (const x of ts.slice().sort((a, b) => a.exitT - b.exitT)) {
    eq += x.r; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq);
  }
  return { n, winRate: wins / n, avgR: tot / n, totalR: tot, pf: gl ? gp / gl : gp ? Infinity : 0, maxDD: dd };
}
const f1 = (x) => (x >= 0 ? '+' : '') + x.toFixed(2);
function row(label, s) {
  if (!s) return '| ' + label + ' | 0 | - | - | - | - | - |';
  const flag = s.n < 30 ? ' *' : '';
  return '| ' + label + ' | ' + s.n + flag + ' | ' + (s.winRate * 100).toFixed(0) + '% | ' + f1(s.avgR) + ' | ' + (isFinite(s.pf) ? s.pf.toFixed(2) : 'inf') + ' | ' + f1(s.totalR) + ' | ' + s.maxDD.toFixed(1) + ' |';
}
const HEAD = '| | Trades | Win rate | Avg R after costs | Profit factor | Total R | Max drawdown (R) |\n|---|---|---|---|---|---|---|';
const MODELS = [['M1', 'Model 1 reversal'], ['M2', 'Model 2 continuation'], ['M3', 'Model 3 previous day']];

function account(ts) {
  let eq = 10000, pk = eq, dd = 0;
  for (const x of ts.slice().sort((a, b) => a.exitT - b.exitT)) {
    eq = Math.max(0, eq * (1 + (x.riskPct / 100) * x.r));
    pk = Math.max(pk, eq); dd = Math.max(dd, (pk - eq) / pk);
  }
  return { end: eq, ret: (eq / 10000 - 1) * 100, dd: dd * 100 };
}

// ---------- main --------------------------------------------------------------
(async () => {
  const trades = [];
  const coverage = [];
  const syms = config.symbols.filter((s) => !ONLY_SYMS || ONLY_SYMS.includes(s.name));
  const tfs = config.timeframes.filter((t) => !ONLY_TFS || ONLY_TFS.includes(t));
  for (const sym of syms) {
    for (const tf of tfs) {
      process.stderr.write('Loading ' + sym.name + ' ' + tf + ' ... ');
      let got;
      try { got = await load(sym, tf); } catch (e) {
        process.stderr.write('failed (' + e.message + ')\n');
        coverage.push('| ' + sym.name + ' | ' + tf + ' | no data (' + e.message + ') | | |');
        continue;
      }
      let cs = got.cs;
      const cutoff = cs.length ? cs[cs.length - 1].t - YEARS * 365.25 * DAY : 0;
      cs = cs.filter((c) => c.t >= cutoff);
      while (cs.length && cs[cs.length - 1].t + TF_MS[tf] > Date.now()) cs.pop();
      if (cs.length < 100) { process.stderr.write('too little data\n'); coverage.push('| ' + sym.name + ' | ' + tf + ' | too little data | | |'); continue; }
      const years = (cs[cs.length - 1].t - cs[0].t) / (365.25 * DAY);
      coverage.push('| ' + sym.name + ' | ' + tf + ' | ' + got.src + ' | ' + years.toFixed(1) + ' | ' + cs.length + ' |');
      process.stderr.write(cs.length + ' candles, ' + years.toFixed(1) + ' years\n');
      const mid = (cs[0].t + cs[cs.length - 1].t) / 2;
      const cost = NOCOST ? 0 : (config.costs && config.costs[sym.name]) || 0;
      const res = E.analyze(cs, config.engine);
      for (const s of res.signals) {
        if (s.outcome.result === 'open') continue;
        const win = s.outcome.result === 'win';
        trades.push({
          sym: sym.name, tf, model: s.model, kind: s.kind, dir: s.dir, win,
          half: s.t < mid ? 1 : 2,
          exitT: cs[s.outcome.exitIdx].t,
          r: (win ? s.rr : -1) - cost / s.risk,
          riskPct: s.kind === 'continuation' ? config.account.riskPctContinuation : config.account.riskPctReversal,
        });
      }
    }
  }

  const L = [];
  L.push('# Backtest report');
  L.push('');
  L.push('Generated ' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC. Period requested: ' + YEARS + ' years. Spread costs ' + (NOCOST ? 'ignored' : 'subtracted from every trade (see config.json costs)') + '. Settings: ' + JSON.stringify(config.engine));
  L.push('');
  L.push('R means the amount risked on a trade. +3R is a win worth three times the risk, -1R is a stopped-out loss. A * means fewer than 30 trades, so treat that row as noise. A trade that hits stop and target in the same candle counts as a loss.');
  L.push('');
  L.push('## Data used');
  L.push('| Market | Timeframe | Source | Years | Candles |\n|---|---|---|---|---|');
  L.push(coverage.join('\n'));
  L.push('');
  L.push('## All markets and timeframes, by model');
  L.push(HEAD);
  L.push(row('All models', stats(trades)));
  for (const [k, name] of MODELS) L.push(row(name, stats(trades.filter((t) => t.model === k))));
  L.push('');
  L.push('## By market');
  for (const sym of syms) {
    const ts = trades.filter((t) => t.sym === sym.name);
    L.push('', '### ' + sym.name, HEAD, row('All models', stats(ts)));
    for (const [k, name] of MODELS) L.push(row(name, stats(ts.filter((t) => t.model === k))));
  }
  L.push('', '## By timeframe', HEAD);
  for (const tf of tfs) L.push(row(tf + ' all models', stats(trades.filter((t) => t.tf === tf))));
  L.push('', '## Long vs short', HEAD);
  L.push(row('Long', stats(trades.filter((t) => t.dir === 'long'))));
  L.push(row('Short', stats(trades.filter((t) => t.dir === 'short'))));
  L.push('', '## First half vs second half of each data set', 'A real edge should show up in both halves. One good half and one bad half usually means luck or a market regime that has passed.', HEAD);
  for (const [k, name] of MODELS) {
    L.push(row(name + ', first half', stats(trades.filter((t) => t.model === k && t.half === 1))));
    L.push(row(name + ', second half', stats(trades.filter((t) => t.model === k && t.half === 2))));
  }
  L.push('', '## What this would have done to an account', 'Starting at 10,000, risking ' + config.account.riskPctReversal + '% on reversals and ' + config.account.riskPctContinuation + '% on continuations, taking every signal one after another on every timeframe of the market. Real trading would overlap trades, so treat this as a rough guide only.', '', '| Market | Ending balance | Return | Worst drop from a peak |', '|---|---|---|---|');
  for (const sym of syms) {
    const ts = trades.filter((t) => t.sym === sym.name);
    if (!ts.length) continue;
    const a = account(ts);
    L.push('| ' + sym.name + ' | ' + a.end.toFixed(0) + ' | ' + (a.ret >= 0 ? '+' : '') + a.ret.toFixed(0) + '% | -' + a.dd.toFixed(0) + '% |');
  }
  L.push('', '## Not modelled', 'Slippage, commission, swap fees, volume profile, delta, session filters. Futures prices from Yahoo differ slightly from CFD prices. The rules were not tuned on this data, but any later tuning on it would make the results look better than they will be live.');
  const text = L.join('\n') + '\n';
  fs.writeFileSync(path.join(__dirname, 'report.md'), text);
  console.log(text);
})().catch((e) => { console.error(e); process.exit(1); });
