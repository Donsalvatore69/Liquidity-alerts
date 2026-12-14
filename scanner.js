#!/usr/bin/env node
/*
 * Scans your markets for the 3 models and sends a push notification (ntfy.sh).
 *
 *   node scanner.js                 scan and send alerts
 *   node scanner.js --dry           scan and print alerts, send nothing
 *   node scanner.js --test          send one test notification
 *   node scanner.js --backtest      print historical stats per market/timeframe
 *
 * Needs env var NTFY_TOPIC (your private topic name). Optional: NTFY_SERVER.
 */
const fs = require('fs');
const path = require('path');
const E = require('./engine.js');

const args = new Set(process.argv.slice(2));
const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const SENT_FILE = path.join(__dirname, 'sent.json');
const NTFY_SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');
const TOPIC = process.env.NTFY_TOPIC;

const TF_MS = { '15m': 15 * 60e3, '1h': 3600e3, '4h': 4 * 3600e3, '1d': 86400e3, '1w': 7 * 86400e3 };
const YAHOO = {
  '15m': { interval: '15m', range: '60d' },
  '1h': { interval: '60m', range: '6mo' },
  '4h': { interval: '60m', range: '6mo', resampleHours: 4 },
  '1d': { interval: '1d', range: '2y' },
  '1w': { interval: '1wk', range: '10y' },
};
const BINANCE = { '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1d', '1w': '1w' };

async function getJSON(url, headers) {
  const res = await fetch(url, { headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 liquidity-alerts' }, headers || {}) });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
  return res.json();
}

async function fetchYahoo(symbol, tf) {
  const p = YAHOO[tf];
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) +
    '?interval=' + p.interval + '&range=' + p.range + '&includePrePost=false';
  const j = await getJSON(url);
  const r = j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.timestamp) throw new Error('No data from Yahoo for ' + symbol);
  const q = r.indicators.quote[0];
  let cs = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.open[i] == null || q.high[i] == null || q.low[i] == null || q.close[i] == null) continue;
    cs.push({ t: r.timestamp[i] * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] });
  }
  if (p.resampleHours) cs = E.resample(cs, p.resampleHours, 0);
  return cs;
}

async function fetchBinance(symbol, tf) {
  // data-api.binance.vision is Binance's public market-data mirror and works from US servers
  const url = 'https://data-api.binance.vision/api/v3/klines?symbol=' + symbol + '&interval=' + BINANCE[tf] + '&limit=1000';
  const rows = await getJSON(url);
  return rows.map((k) => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4] }));
}

async function loadCandles(sym, tf) {
  let cs;
  if (sym.binance) {
    try {
      cs = await fetchBinance(sym.binance, tf);
    } catch (e) {
      if (!sym.yahoo) throw e;
      cs = await fetchYahoo(sym.yahoo, tf);
    }
  } else {
    cs = await fetchYahoo(sym.yahoo, tf);
  }
  // drop the candle that is still forming
  const now = Date.now();
  while (cs.length && cs[cs.length - 1].t + TF_MS[tf] > now) cs.pop();
  return cs;
}

function fmt(n) {
  const a = Math.abs(n);
  return n.toFixed(a >= 1000 ? 1 : 2);
}

function buildAlert(sym, tf, sig) {
  const isLong = sig.dir === 'long';
  const modelName = {
    M1: 'Model 1 reversal',
    M2: 'Model 2 continuation',
    M3: 'Model 3 previous day ' + sig.kind,
  }[sig.model];
  const title = (isLong ? 'LONG ' : 'SHORT ') + sym.name + ' ' + tf.toUpperCase() + ' | ' + modelName;
  const riskPct = sig.kind === 'continuation' ? config.account.riskPctContinuation : config.account.riskPctReversal;
  const sz = E.sizing(sig.entry, sig.stop, config.account.balance, riskPct);
  const lines = [];
  lines.push('Entry ' + fmt(sig.entry));
  lines.push('Stop ' + fmt(sig.stop) + ' (' + fmt(sz.stopDistance) + ' pts)');
  if (sig.kind === 'continuation' && sig.targets) {
    lines.push('Targets ' + sig.targets.map((t) => t.r + 'R ' + fmt(t.price)).join(' | '));
  } else {
    lines.push('Target ' + fmt(sig.target) + ' (' + sig.rr.toFixed(1) + 'R)');
  }
  if (sig.level.type === 'prevday') {
    lines.push('Previous day: high ' + fmt(sig.level.high) + ' / low ' + fmt(sig.level.low));
  } else {
    lines.push('Zone: ' + fmt(sig.level.low) + ' to ' + fmt(sig.level.high) + ' (' + sig.level.candles + '-candle ' + (sig.level.pushDir === 1 ? 'up' : 'down') + ' move)');
  }
  let why;
  if (sig.kind === 'continuation') why = 'Price closed beyond the line, retested it and held';
  else if (sig.trigger === 'wick-close') why = 'Price wicked through the line and the candle closed back inside';
  else why = sig.how === 'wick'
    ? 'Price wicked through the line, then the next candle engulfed it'
    : 'Price closed through the line, then the next candle engulfed it';
  lines.push(why + '.');
  lines.push('Risk ' + riskPct + '% = ' + sz.riskAmount.toFixed(0) + ' on a ' + config.account.balance + ' account');
  lines.push('Not checked: volume profile and delta. Confirm on your chart before entering.');
  lines.push('Candle closed ' + new Date(sig.t + TF_MS[tf]).toISOString().slice(0, 16).replace('T', ' ') + ' UTC');
  return { title, message: lines.join('\n'), tags: [isLong ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend'] };
}

async function push(alert) {
  if (!TOPIC) throw new Error('Set the NTFY_TOPIC environment variable');
  const res = await fetch(NTFY_SERVER + '/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: TOPIC, title: alert.title, message: alert.message, tags: alert.tags, priority: 4 }),
  });
  if (!res.ok) throw new Error('ntfy error ' + res.status + ': ' + (await res.text()));
}

function loadSent() {
  try {
    return JSON.parse(fs.readFileSync(SENT_FILE, 'utf8'));
  } catch (e) {
    return {};
  }
}

async function main() {
  if (args.has('--test')) {
    await push({ title: 'Liquidity alerts connected', message: 'If you can read this on your phone, notifications work.', tags: ['white_check_mark'] });
    console.log('Test notification sent to topic "' + TOPIC + '"');
    return;
  }

  const sent = loadSent();
  const cutoff = Date.now() - 7 * 86400e3;
  for (const k of Object.keys(sent)) if (sent[k] < cutoff) delete sent[k];

  let fresh = 0;
  let failures = 0;
  for (const sym of config.symbols) {
    for (const tf of config.timeframes) {
      let cs;
      try {
        cs = await loadCandles(sym, tf);
      } catch (e) {
        failures++;
        console.error('! ' + sym.name + ' ' + tf + ': ' + e.message);
        continue;
      }
      const r = E.analyze(cs, config.engine);
      if (args.has('--backtest')) {
        const s = r.stats;
        console.log(sym.name.padEnd(10), tf.padEnd(4), 'bars=' + cs.length,
          ['M1', 'M2', 'M3'].map((k) => k + ' n=' + s[k].trades + ' win=' + (s[k].winRate == null ? '-' : (s[k].winRate * 100).toFixed(0) + '%') + ' avgR=' + (s[k].avgR == null ? '-' : s[k].avgR.toFixed(2))).join(' | '));
        continue;
      }
      const minIdx = cs.length - config.alertWindowBars;
      for (const sig of r.signals) {
        if (sig.idx < minIdx) continue;
        const key = sym.name + '|' + tf + '|' + sig.id;
        if (sent[key]) continue;
        const alert = buildAlert(sym, tf, sig);
        console.log('>> ' + alert.title + '\n' + alert.message + '\n');
        if (!args.has('--dry')) {
          await push(alert);
          sent[key] = Date.now();
        }
        fresh++;
      }
    }
  }

  if (!args.has('--dry') && !args.has('--backtest')) fs.writeFileSync(SENT_FILE, JSON.stringify(sent, null, 1));
  if (!args.has('--backtest')) console.log('Done. ' + fresh + ' new signal(s), ' + failures + ' data error(s).');
  if (failures && failures === config.symbols.length * config.timeframes.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
