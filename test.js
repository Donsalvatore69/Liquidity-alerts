const assert = require('assert');
const E = require('./engine.js');

const HOUR = 3600000;
const mk = (i, o, h, l, c, t0 = 0) => ({ t: t0 + i * HOUR, o, h, l, c });

function chop(n, startIdx = 0, base = 100) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const up = i % 2 === 0;
    out.push(mk(startIdx + i, up ? base : base + 0.4, base + 0.6, base - 0.6, up ? base + 0.4 : base));
  }
  return out;
}

const cfg = { dayStartUTC: 0, usePrevDay: false, zoneMode: 'candles' };

// ---- Swing mode: a selloff with a green candle inside it (your BTC chart) ---
(function swing() {
  const cs = chop(40);
  let i = 40;
  cs.push(mk(i++, 100, 100.5, 97, 97.5));
  cs.push(mk(i++, 97.5, 98.5, 95, 95.5));
  cs.push(mk(i++, 95.5, 96.8, 94.5, 96.5)); // green candle inside the leg
  cs.push(mk(i++, 96.5, 96.8, 92, 92.5));
  cs.push(mk(i++, 92.5, 93, 89, 89.5));
  cs.push(mk(i++, 89.5, 90.5, 86, 86.5));
  cs.push(mk(i++, 86.5, 87.5, 84, 84.2)); // low of the leg = 84
  cs.push(mk(i++, 84.2, 88, 84.3, 87.5)); // rally starts
  cs.push(mk(i++, 87.5, 91, 87, 90.5));
  cs.push(mk(i++, 90.5, 94, 90, 93.5));
  cs.push(mk(i++, 93.5, 98, 93, 97.5));
  cs.push(mk(i++, 97.5, 101.5, 97, 101)); // closes above the zone high (100.6)
  cs.push(mk(i++, 101.2, 101.3, 95, 96)); // bearish engulf
  cs.push(mk(i++, 96, 96.5, 83, 83.5)); // runs to the opposite line
  const base = { dayStartUTC: 0, usePrevDay: false };
  const r = E.analyze(cs, base);
  const z = r.zones.filter((x) => Math.abs(x.high - 100.6) < 1e-9 && x.low === 84);
  assert.strictEqual(z.length, 1, 'swing zone 100.6 / 84 should exist');
  assert.ok(z[0].candles >= 7, 'zone spans the whole leg');
  const s = r.signals.filter((x) => x.model === 'M1' && x.level.low === 84);
  assert.strictEqual(s.length, 1, 'swing M1 count: ' + s.length);
  assert.strictEqual(s[0].dir, 'short');
  assert.strictEqual(s[0].target, 84);
  assert.strictEqual(s[0].outcome.result, 'win');
  // the strict 3-candles-in-a-row mode does not see this leg
  const strict = E.analyze(cs, Object.assign({ zoneMode: 'candles' }, base));
  assert.strictEqual(strict.zones.filter((x) => Math.abs(x.high - 100.6) < 1e-9 && x.low === 84).length, 0, 'candle mode should miss the full leg');
  console.log('ok  swing zone with a mixed-colour leg -> M1 short, target = leg low (candle mode only sees the last 4 red candles)');
})();

// ---- Model 1: push up, exhaustion, break, bearish engulf -> short ------
(function m1() {
  const cs = chop(20);
  let i = 20;
  cs.push(mk(i++, 100, 102.2, 99.9, 102));
  cs.push(mk(i++, 102, 104.2, 101.9, 104));
  cs.push(mk(i++, 104, 106.2, 103.9, 106)); // push: 3 green
  cs.push(mk(i++, 106, 106.1, 104.5, 105)); // exhaustion (red)
  cs.push(mk(i++, 105, 107, 104.8, 106.5)); // break of 106.2, closes outside
  cs.push(mk(i++, 107, 107.1, 103, 104)); // engulfs
  cs.push(mk(i++, 104, 104.5, 99, 99.5)); // runs to target 99.9
  const r = E.analyze(cs, cfg);
  const s = r.signals.filter((x) => x.model === 'M1');
  assert.strictEqual(s.length, 1, 'M1 count');
  assert.strictEqual(s[0].dir, 'short');
  assert.strictEqual(s[0].entry, 104);
  assert.strictEqual(s[0].target, 99.9);
  assert.strictEqual(s[0].outcome.result, 'win');
  console.log('ok  M1 reversal short', 'rr=' + s[0].rr.toFixed(2));
})();

// ---- Wick entry: wick through the line, closes back inside ----------------
(function wickEntry() {
  const cs = chop(20);
  let i = 20;
  cs.push(mk(i++, 100, 102.2, 99.9, 102));
  cs.push(mk(i++, 102, 104.2, 101.9, 104));
  cs.push(mk(i++, 104, 106.2, 103.9, 106));
  cs.push(mk(i++, 106, 106.1, 104.5, 105)); // exhaustion
  cs.push(mk(i++, 105, 107, 104.8, 105.5)); // wicks above 106.2, closes inside
  cs.push(mk(i++, 105.5, 106, 105, 105.4)); // small candle, no engulf
  cs.push(mk(i++, 105.4, 105.6, 99, 99.5));
  const on = E.analyze(cs, Object.assign({}, cfg, { zoneWickEntry: true })).signals.filter((x) => x.model === 'M1');
  assert.strictEqual(on.length, 1, 'wick entry on');
  assert.strictEqual(on[0].trigger, 'wick-close');
  assert.strictEqual(on[0].entry, 105.5);
  assert.ok(on[0].stop > 107, 'stop sits beyond the wick high');
  const off = E.analyze(cs, Object.assign({}, cfg, { zoneWickEntry: false })).signals.filter((x) => x.model === 'M1');
  assert.strictEqual(off.length, 0, 'engulf required when wick entry is off');
  console.log('ok  wick-close entry on, and skipped when engulf is required');
})();

// ---- Model 1 mirror: push down, sweep low, bullish engulf -> long ------
(function m1mirror() {
  const cs = chop(20);
  let i = 20;
  cs.push(mk(i++, 100, 100.1, 97.8, 98));
  cs.push(mk(i++, 98, 98.1, 95.8, 96));
  cs.push(mk(i++, 96, 96.1, 93.8, 94)); // 3 red
  cs.push(mk(i++, 94, 95.5, 93.9, 95)); // exhaustion (green)
  cs.push(mk(i++, 95, 95.2, 93, 93.5)); // break of 93.8 low, closes outside
  cs.push(mk(i++, 93, 97, 92.9, 96)); // bullish engulf
  cs.push(mk(i++, 96, 101, 95.9, 100.5));
  const r = E.analyze(cs, cfg);
  const s = r.signals.filter((x) => x.model === 'M1');
  assert.strictEqual(s.length, 1, 'M1 mirror count');
  assert.strictEqual(s[0].dir, 'long');
  console.log('ok  M1 reversal long (mirror)');
})();

// ---- Model 2: break, retest holds -> continuation long ------------------
(function m2() {
  const cs = chop(20);
  let i = 20;
  cs.push(mk(i++, 100, 102.2, 99.9, 102));
  cs.push(mk(i++, 102, 104.2, 101.9, 104));
  cs.push(mk(i++, 104, 106.2, 103.9, 106));
  cs.push(mk(i++, 106, 106.1, 104.5, 105));
  cs.push(mk(i++, 105, 107, 104.8, 106.5)); // break, closes outside
  cs.push(mk(i++, 106.5, 107.5, 106, 107)); // retest touches 106.2, holds
  cs.push(mk(i++, 107, 112, 106.9, 111.5)); // runs
  const r = E.analyze(cs, cfg);
  const s = r.signals.filter((x) => x.model === 'M2');
  assert.strictEqual(s.length, 1, 'M2 count');
  assert.strictEqual(s[0].dir, 'long');
  assert.strictEqual(s[0].kind, 'continuation');
  assert.strictEqual(s[0].targets.length, 3);
  assert.strictEqual(s[0].outcome.result, 'win');
  assert.ok(Math.abs(s[0].rr - 3) < 1e-9);
  console.log('ok  M2 continuation long', 'entry=' + s[0].entry);
})();

// ---- Model 2 failure: retest closes back inside -> no trade -------------
(function m2fail() {
  const cs = chop(20);
  let i = 20;
  cs.push(mk(i++, 100, 102.2, 99.9, 102));
  cs.push(mk(i++, 102, 104.2, 101.9, 104));
  cs.push(mk(i++, 104, 106.2, 103.9, 106));
  cs.push(mk(i++, 106, 106.1, 104.5, 105));
  cs.push(mk(i++, 105, 107, 104.8, 106.5));
  cs.push(mk(i++, 106.5, 106.6, 105.5, 106)); // retest closes inside zone
  cs.push(mk(i++, 106, 108, 105, 107));
  const r = E.analyze(cs, cfg);
  assert.strictEqual(r.signals.filter((x) => x.model === 'M2').length, 0);
  console.log('ok  M2 skipped when retest closes back inside');
})();

// ---- Model 3: previous day wick -> entry on that candle's close ---------
(function m3() {
  const cs = [];
  // day 0 is treated as possibly partial by the engine, so start with a filler day
  for (let h = 0; h < 24; h++) cs.push(mk(h, 105, 106, 104, 105.2));
  for (let h = 0; h < 24; h++) {
    const up = h % 2 === 0;
    let o = up ? 104 : 106;
    let c = up ? 106 : 104;
    let hi = 107;
    let lo = 103;
    if (h === 5) hi = 110;
    if (h === 15) lo = 100;
    cs.push(mk(24 + h, o, hi, lo, c));
  }
  for (let h = 0; h < 6; h++) {
    const up = h % 2 === 0;
    let o = up ? 105 : 107;
    let c = up ? 107 : 105;
    let hi = 108;
    let lo = 104.5;
    if (h === 3) {
      o = 107.5; hi = 111; lo = 107; c = 108; // wicks above 110, closes inside
    }
    cs.push(mk(48 + h, o, hi, lo, c));
  }
  const r = E.analyze(cs, { dayStartUTC: 0, useZones: false });
  const s = r.signals.filter((x) => x.model === 'M3');
  assert.strictEqual(s.length, 1, 'M3 count: ' + s.length);
  assert.strictEqual(s[0].dir, 'short');
  assert.strictEqual(s[0].entry, 108);
  assert.strictEqual(s[0].target, 100);
  assert.strictEqual(s[0].idx, 51);
  console.log('ok  M3 previous-day wick short, entered on wick candle close');
})();

// ---- No lookahead: signals on a prefix match the full run --------------
(function causal() {
  let seed = 42;
  const rnd = () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const cs = [];
  let p = 1000;
  for (let i = 0; i < 3000; i++) {
    const o = p;
    const c = o + (rnd() - 0.5) * 6;
    const h = Math.max(o, c) + rnd() * 2;
    const l = Math.min(o, c) - rnd() * 2;
    cs.push({ t: i * HOUR, o, h, l, c });
    p = c;
  }
  const full = E.analyze(cs, { dayStartUTC: 0 });
  assert.ok(full.signals.length > 20, 'expected signals on random data, got ' + full.signals.length);
  for (const n of [800, 1500, 2300]) {
    const part = E.analyze(cs.slice(0, n), { dayStartUTC: 0 });
    const ids = new Set(full.signals.filter((s) => s.idx < n - 1).map((s) => s.id));
    const pids = new Set(part.signals.filter((s) => s.idx < n - 1).map((s) => s.id));
    assert.deepStrictEqual([...pids].sort(), [...ids].sort(), 'prefix mismatch at ' + n);
  }
  console.log('ok  no lookahead (' + full.signals.length + ' signals on random data, prefixes identical)');
  const st = full.stats;
  console.log('    random-walk stats (expect about coin-flip, nothing to find):',
    ['M1', 'M2', 'M3'].map((k) => k + ' n=' + st[k].trades + ' avgR=' + (st[k].avgR == null ? '-' : st[k].avgR.toFixed(2))).join(' | '));
})();

// ---- Break-even stop ---------------------------------------------------
(function breakEven() {
  const sig = { dir: 'long', idx: 0, entry: 100, stop: 98, target: 106, rr: 3 };
  const base = [mk(0, 100, 100, 100, 100)];
  // reaches +1 (trigger), then falls back through entry -> stopped at entry for 0R
  let o = E.simulate(base.concat([mk(1, 100, 101.5, 99.5, 101), mk(2, 101, 101.2, 99.9, 100)]), sig, 1);
  assert.strictEqual(o.result, 'be'); assert.strictEqual(o.r, 0); assert.strictEqual(o.exitIdx, 2);
  // same candle that reaches the trigger also dips below entry: stop has not moved yet, so no exit
  o = E.simulate(base.concat([mk(1, 100, 101.5, 99.5, 101), mk(2, 101, 107, 100.5, 106)]), sig, 1);
  assert.strictEqual(o.result, 'win');
  // off: same path without break-even is a normal win/loss logic
  o = E.simulate(base.concat([mk(1, 100, 101.5, 99.5, 101), mk(2, 101, 101.2, 99.9, 100), mk(3, 100, 100.5, 97.5, 98)]), sig, 0);
  assert.strictEqual(o.result, 'loss');
  // short mirror
  const sh = { dir: 'short', idx: 0, entry: 100, stop: 102, target: 94, rr: 3 };
  o = E.simulate(base.concat([mk(1, 100, 100.5, 98.5, 99), mk(2, 99, 100.1, 98.8, 100)]), sh, 1);
  assert.strictEqual(o.result, 'be'); assert.strictEqual(o.r, 0);
  // stop hit before the trigger is a normal -1R loss even with break-even on
  o = E.simulate(base.concat([mk(1, 100, 100.4, 97.5, 98)]), sig, 1);
  assert.strictEqual(o.result, 'loss'); assert.strictEqual(o.r, -1);
  console.log('ok  break-even: 0R exit after trigger, no same-candle cheating, short mirror, -1R before trigger');
})();

// ---- Untouched targets (FVG / swing) + break-even on random data -------
(function untouched() {
  let seed = 7;
  const rnd = () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const cs = [];
  let p = 1000;
  for (let i = 0; i < 3000; i++) {
    const o = p, c = o + (rnd() - 0.5) * 8, h = Math.max(o, c) + rnd() * 2, l = Math.min(o, c) - rnd() * 2;
    cs.push({ t: i * HOUR, o, h, l, c });
    p = c;
  }
  const over = { dayStartUTC: 0, targetMode: 'untouched', breakEvenPts: 1 };
  const full = E.analyze(cs, over);
  assert.ok(full.signals.length > 10, 'expected untouched-mode signals, got ' + full.signals.length);
  for (const x of full.signals) {
    assert.ok(x.rr >= 2 - 1e-9, 'target must be at least 2R away');
    assert.ok(['swing high', 'swing low', 'fair value gap'].includes(x.targetKind));
    assert.ok(x.dir === 'long' ? x.target > x.entry : x.target < x.entry);
    assert.ok(['win', 'loss', 'be', 'open'].includes(x.outcome.result));
  }
  assert.ok(full.signals.some((x) => x.outcome.result === 'be'), 'expected some break-even exits');
  const key = (arr, n) => arr.filter((x) => x.idx < n - 1).map((x) => x.id + '@' + x.target.toFixed(6)).sort();
  for (const n of [900, 1700, 2400]) {
    const part = E.analyze(cs.slice(0, n), over);
    assert.deepStrictEqual(key(part.signals, n), key(full.signals, n), 'untouched-mode prefix mismatch at ' + n);
  }
  console.log('ok  untouched targets: all >=2R, correct side, no lookahead (' + full.signals.length + ' signals, prefixes identical incl. targets)');
})();

console.log('\nall engine tests passed');
