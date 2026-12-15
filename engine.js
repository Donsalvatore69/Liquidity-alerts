/*
 * Liquidity strategy engine (shared by the scanner and the web app).
 *
 * Candle format: { t: ms epoch (candle OPEN time), o, h, l, c }
 *
 * Model 1 (reversal)     : 3+ candle push, exhaustion, mark the high/low of the move.
 *                          Price wicks/breaks a line, the NEXT candle engulfs the break
 *                          candle -> trade the reversal, target the opposite line.
 * Model 2 (continuation) : same formation, but price closes beyond the line, retests it
 *                          and the retest candle does NOT close back inside -> trade the
 *                          continuation, target contRR (3-8R).
 * Model 3 (previous day) : same logic on the previous day's high/low. A wick through the
 *                          level is entered on the close of that candle (no engulf wait).
 *                          A close beyond the level is traded on the close of the retest
 *                          candle if it holds.
 *
 * Everything is evaluated candle by candle in order, so a signal only ever uses
 * candles that had already closed when it fired.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LiqEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULTS = {
    zoneMode: 'swing', // 'swing' = a leg between two confirmed swing points (candle colours may mix)
    //                    'candles' = strictly 3+ same-colour candles in a row
    swingATR: 2.0, // swing mode: pullback needed to confirm the leg is exhausted (x ATR)
    minRun: 3, // candles in the push
    minZoneATR: 1.0, // zone must be at least this many ATRs tall
    atrPeriod: 14,
    zoneMaxAge: 60, // bars a zone stays live after it forms
    retestMaxBars: 20, // bars to wait for the retest after a closed break
    minRR: 1.0, // skip reversals with less than this reward:risk
    contRR: 3, // continuation target in R (your range: 3-8)
    stopBufferATR: 0.1, // stop padding beyond the candle extreme
    breakEvenPts: 0, // move the stop to entry once price is this many points in profit (0 = off)
    targetMode: 'level', // 'level' = opposite line (reversal) or contRR (continuation); 'untouched' = nearest untouched FVG or swing level
    targetMinRR: 2, // untouched mode: the target must be at least this many R away, otherwise skip the trade
    targetLookback: 500, // untouched mode: how many candles back to look for levels
    pivotBars: 5, // untouched mode: a swing high/low needs this many lower/higher candles on each side
    engulfToleranceATR: 0.1, // open may be this far inside the break candle body
    dayStartUTC: 22, // hour (UTC) the trading day rolls over
    zoneWickEntry: true, // zones: a wick through a line that closes back inside is entered on that close.
    //                      false = always wait for the next candle to engulf (original wording of model 1)
    useZones: true, // models 1 and 2
    usePrevDay: true, // model 3
  };

  const DAY = 86400000;

  function dirOf(c) {
    const range = c.h - c.l;
    if (range <= 0) return 0;
    if (Math.abs(c.c - c.o) / range < 0.1) return 0; // doji breaks a run
    return c.c > c.o ? 1 : -1;
  }

  function computeATR(cs, period) {
    const atr = new Array(cs.length).fill(null);
    let sum = 0;
    for (let i = 0; i < cs.length; i++) {
      const pc = i > 0 ? cs[i - 1].c : cs[i].o;
      const tr = Math.max(cs[i].h - cs[i].l, Math.abs(cs[i].h - pc), Math.abs(cs[i].l - pc));
      if (i < period) {
        sum += tr;
        if (i === period - 1) atr[i] = sum / period;
      } else {
        atr[i] = (atr[i - 1] * (period - 1) + tr) / period;
      }
    }
    return atr;
  }

  // ---- zones from 3+ candle pushes --------------------------------------
  function findZones(cs, atr, cfg) {
    const zones = [];
    let runDir = 0;
    let runStart = 0;
    for (let i = 0; i < cs.length; i++) {
      const d = dirOf(cs[i]);
      if (runDir !== 0 && d === runDir) continue;
      if (runDir !== 0) {
        const len = i - runStart;
        if (len >= cfg.minRun) {
          let hi = -Infinity;
          let lo = Infinity;
          for (let k = runStart; k < i; k++) {
            if (cs[k].h > hi) hi = cs[k].h;
            if (cs[k].l < lo) lo = cs[k].l;
          }
          // the exhaustion candle can extend the extreme of the move
          if (runDir === 1) hi = Math.max(hi, cs[i].h);
          else lo = Math.min(lo, cs[i].l);
          const a = atr[runStart] || atr[i];
          if (!a || hi - lo >= cfg.minZoneATR * a) {
            zones.push({
              id: 'Z' + cs[i].t,
              pushDir: runDir, // 1 = buying push, -1 = selling push
              candles: len,
              high: hi,
              low: lo,
              formedIdx: i,
              activeFrom: i + 1,
              t: cs[i].t,
            });
          }
        }
      }
      runDir = d;
      runStart = i;
    }
    return zones;
  }

  // ---- zones from swing legs ---------------------------------------------
  // A leg runs from one swing point to the next. A swing point is confirmed once price
  // pulls back swingATR x ATR from the extreme (that pullback is the "exhaustion").
  // The zone is the high and low of the leg and goes live on the candle after confirmation.
  function findSwingZones(cs, atr, cfg) {
    const zones = [];
    let dir = 0;
    let hiI = 0;
    let loI = 0;
    let startI = 0;
    let extI = 0;

    const emit = (s, e, i, legDir) => {
      let hi = -Infinity;
      let lo = Infinity;
      for (let k = s; k <= e; k++) {
        if (cs[k].h > hi) hi = cs[k].h;
        if (cs[k].l < lo) lo = cs[k].l;
      }
      const a = atr[i];
      if (e - s + 1 < cfg.minRun) return;
      if (a && hi - lo < cfg.minZoneATR * a) return;
      zones.push({
        id: 'Z' + cs[s].t + '-' + cs[e].t,
        pushDir: legDir,
        candles: e - s + 1,
        high: hi,
        low: lo,
        formedIdx: i,
        activeFrom: i + 1,
        t: cs[i].t,
      });
    };

    for (let i = 1; i < cs.length; i++) {
      const a = atr[i];
      if (!a) continue;
      const thr = cfg.swingATR * a;
      const c = cs[i];
      if (dir === 0) {
        if (c.h > cs[hiI].h) hiI = i;
        if (c.l < cs[loI].l) loI = i;
        if (cs[hiI].h - cs[loI].l >= thr) {
          if (loI < hiI) { dir = 1; startI = loI; extI = hiI; }
          else { dir = -1; startI = hiI; extI = loI; }
        }
      } else if (dir === 1) {
        if (c.h > cs[extI].h) extI = i;
        else if (cs[extI].h - c.l >= thr) {
          emit(startI, extI, i, 1);
          dir = -1; startI = extI; extI = i;
        }
      } else {
        if (c.l < cs[extI].l) extI = i;
        else if (c.h - cs[extI].l >= thr) {
          emit(startI, extI, i, -1);
          dir = 1; startI = extI; extI = i;
        }
      }
    }
    return zones;
  }

  // ---- state machine for one pair of lines (zone or previous day) --------
  function scanLevel(cs, atr, lv, from, to, cfg, wickImmediate) {
    const out = [];
    let state = 'armed';
    let pend = null;
    let ret = null;
    const last = Math.min(to, cs.length - 1);
    const buf = (j) => cfg.stopBufferATR * (atr[j] || 0);

    for (let j = from; j <= last; j++) {
      const c = cs[j];

      if (state === 'pending') {
        const b = cs[pend.idx];
        const tol = cfg.engulfToleranceATR * (atr[j] || 0);
        const bodyHi = Math.max(b.o, b.c);
        const bodyLo = Math.min(b.o, b.c);
        const engulf =
          pend.side === 'top'
            ? c.c < c.o && c.c < bodyLo && c.o >= bodyHi - tol
            : c.c > c.o && c.c > bodyHi && c.o <= bodyLo + tol;
        if (engulf) {
          const sig = pend.side === 'top'
            ? makeSignal('short', 'reversal', j, c.c, Math.max(b.h, c.h) + buf(j), lv.low, lv, cfg, cs, {
                breakIdx: pend.idx,
                how: pend.closedOutside ? 'break' : 'wick',
                trigger: 'engulf',
              })
            : makeSignal('long', 'reversal', j, c.c, Math.min(b.l, c.l) - buf(j), lv.high, lv, cfg, cs, {
                breakIdx: pend.idx,
                how: pend.closedOutside ? 'break' : 'wick',
                trigger: 'engulf',
              });
          if (sig && sig.rr >= cfg.minRR) out.push(sig);
          return out;
        }
        if (pend.closedOutside) {
          state = 'retest';
          ret = { side: pend.side, from: j };
        } else {
          state = 'armed';
        }
      }

      if (state === 'retest') {
        if (j - ret.from > cfg.retestMaxBars) return out;
        if (ret.side === 'top') {
          if (c.l <= lv.high) {
            if (c.c > lv.high) {
              const sig = makeContinuation('long', j, c, lv, cfg, cs, buf(j), c.l - buf(j));
              if (sig) out.push(sig);
            }
            return out; // held -> signal, closed back inside -> failed
          }
        } else if (c.h >= lv.low) {
          if (c.c < lv.low) {
            const sig = makeContinuation('short', j, c, lv, cfg, cs, buf(j), c.h + buf(j));
            if (sig) out.push(sig);
          }
          return out;
        }
        continue;
      }

      if (state === 'armed') {
        const brTop = c.h > lv.high;
        const brBot = c.l < lv.low;
        if (brTop && brBot) return out; // outside bar, ambiguous, drop the level
        if (brTop || brBot) {
          const side = brTop ? 'top' : 'bottom';
          const closedOutside = side === 'top' ? c.c > lv.high : c.c < lv.low;
          if (wickImmediate && !closedOutside) {
            const sig = side === 'top'
              ? makeSignal('short', 'reversal', j, c.c, c.h + buf(j), lv.low, lv, cfg, cs, { breakIdx: j, how: 'wick', trigger: 'wick-close' })
              : makeSignal('long', 'reversal', j, c.c, c.l - buf(j), lv.high, lv, cfg, cs, { breakIdx: j, how: 'wick', trigger: 'wick-close' });
            if (sig && sig.rr >= cfg.minRR) out.push(sig);
            return out;
          }
          state = 'pending';
          pend = { side, idx: j, closedOutside };
        }
      }
    }
    return out;
  }

  function makeContinuation(side, j, c, lv, cfg, cs, buf, stop) {
    const entry = c.c;
    const risk = Math.abs(entry - stop);
    if (risk <= 0) return null;
    const sgn = side === 'long' ? 1 : -1;
    const target = entry + sgn * cfg.contRR * risk;
    const sig = makeSignal(side, 'continuation', j, entry, stop, target, lv, cfg, cs, { trigger: 'retest' });
    if (sig) sig.targets = [3, 5, 8].map((r) => ({ r, price: entry + sgn * r * risk }));
    return sig;
  }

  function makeSignal(dir, kind, idx, entry, stop, target, lv, cfg, cs, extra) {
    const risk = dir === 'long' ? entry - stop : stop - entry;
    const reward = dir === 'long' ? target - entry : entry - target;
    if (!(risk > 0) || !(reward > 0)) return null;
    const model = lv.type === 'prevday' ? 'M3' : kind === 'reversal' ? 'M1' : 'M2';
    return Object.assign(
      {
        id: model + '|' + lv.id + '|' + cs[idx].t,
        model,
        kind,
        dir,
        idx,
        t: cs[idx].t,
        entry,
        stop,
        target,
        risk,
        rr: reward / risk,
        level: { id: lv.id, type: lv.type, high: lv.high, low: lv.low, candles: lv.candles || null, pushDir: lv.pushDir || null, t: lv.t },
      },
      extra
    );
  }

  // ---- outcome of a signal on later candles (stop first if both hit) -----
  // Break-even: once a candle reaches entry +/- breakEvenPts the stop moves to entry, from the NEXT
  // candle on (we cannot know the order of prices inside one candle). A stopped-at-entry trade is 'be', 0R.
  function simulate(cs, sig, be) {
    let stop = sig.stop;
    let moved = false;
    const trigger = be > 0 ? (sig.dir === 'long' ? sig.entry + be : sig.entry - be) : null;
    for (let j = sig.idx + 1; j < cs.length; j++) {
      const c = cs[j];
      if (sig.dir === 'long') {
        if (c.l <= stop) return moved ? { result: 'be', r: 0, exitIdx: j } : { result: 'loss', r: -1, exitIdx: j };
        if (c.h >= sig.target) return { result: 'win', r: sig.rr, exitIdx: j };
        if (trigger !== null && !moved && c.h >= trigger) { moved = true; stop = sig.entry; }
      } else {
        if (c.h >= stop) return moved ? { result: 'be', r: 0, exitIdx: j } : { result: 'loss', r: -1, exitIdx: j };
        if (c.l <= sig.target) return { result: 'win', r: sig.rr, exitIdx: j };
        if (trigger !== null && !moved && c.l <= trigger) { moved = true; stop = sig.entry; }
      }
    }
    return { result: 'open', r: 0, exitIdx: null };
  }

  // ---- untouched targets: swing highs/lows and fair value gaps nobody has traded back to yet ----
  function buildTargetLevels(cs, cfg) {
    const n = cfg.pivotBars, look = cfg.targetLookback;
    const out = []; // { kind, confirm, price, lo, hi, touched }
    const overlap = (i, lo, hi, from) => {
      for (let k = from; k < cs.length && k <= i + look + n + 2; k++) if (cs[k].l <= hi && cs[k].h >= lo) return k;
      return Infinity;
    };
    for (let i = n; i < cs.length - n; i++) {
      let isH = true, isL = true;
      for (let k = 1; k <= n; k++) {
        if (cs[i - k].h >= cs[i].h || cs[i + k].h > cs[i].h) isH = false;
        if (cs[i - k].l <= cs[i].l || cs[i + k].l < cs[i].l) isL = false;
        if (!isH && !isL) break;
      }
      if (isH) out.push({ kind: 'swing high', confirm: i + n, price: cs[i].h, lo: cs[i].h, hi: cs[i].h, touched: overlap(i, cs[i].h, Infinity, i + n + 1) });
      if (isL) out.push({ kind: 'swing low', confirm: i + n, price: cs[i].l, lo: cs[i].l, hi: cs[i].l, touched: overlap(i, -Infinity, cs[i].l, i + n + 1) });
    }
    for (let i = 2; i < cs.length; i++) {
      const a = cs[i - 2], c = cs[i];
      if (c.l > a.h) out.push({ kind: 'fair value gap', confirm: i, lo: a.h, hi: c.l, touched: overlap(i, a.h, c.l, i + 1) });
      else if (c.h < a.l) out.push({ kind: 'fair value gap', confirm: i, lo: c.h, hi: a.l, touched: overlap(i, c.h, a.l, i + 1) });
    }
    out.sort((x, y) => x.confirm - y.confirm);
    return out;
  }

  // Replace the signal's target with the nearest untouched level at least targetMinRR away. Null = skip.
  function retarget(sig, levels, cfg) {
    const j = sig.idx;
    let best = null;
    // first level that could be in range (binary search on confirm index)
    let lo = 0, hi = levels.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (levels[m].confirm < j - cfg.targetLookback) lo = m + 1; else hi = m; }
    const minDist = cfg.targetMinRR * sig.risk;
    for (let k = lo; k < levels.length && levels[k].confirm <= j; k++) {
      const L = levels[k];
      if (L.touched <= j) continue;
      let price;
      if (sig.dir === 'long') {
        if (L.kind === 'swing low') continue;
        price = L.lo; // first price a rising market would reach
      } else {
        if (L.kind === 'swing high') continue;
        price = L.hi;
      }
      const dist = sig.dir === 'long' ? price - sig.entry : sig.entry - price;
      if (dist < minDist) continue;
      if (!best || dist < best.dist) best = { dist, price, kind: L.kind };
    }
    if (!best) return null;
    sig.target = best.price;
    sig.rr = best.dist / sig.risk;
    sig.targetKind = best.kind;
    sig.targets = [{ r: Math.round(sig.rr * 10) / 10, price: best.price }];
    return sig;
  }

  function dayKey(t, cfg) {
    return Math.floor((t - cfg.dayStartUTC * 3600000) / DAY);
  }

  function prevDayLevels(cs, cfg) {
    const groups = [];
    let cur = null;
    for (let i = 0; i < cs.length; i++) {
      const k = dayKey(cs[i].t, cfg);
      if (!cur || cur.key !== k) {
        cur = { key: k, first: i, last: i, high: cs[i].h, low: cs[i].l };
        groups.push(cur);
      } else {
        cur.last = i;
        if (cs[i].h > cur.high) cur.high = cs[i].h;
        if (cs[i].l < cur.low) cur.low = cs[i].l;
      }
    }
    const levels = [];
    // group 0 may be partial, so the first usable "previous day" is group 1
    for (let g = 2; g < groups.length; g++) {
      const p = groups[g - 1];
      levels.push({
        id: 'PD' + groups[g].key,
        type: 'prevday',
        high: p.high,
        low: p.low,
        from: groups[g].first,
        to: groups[g].last,
        t: cs[groups[g].first].t,
      });
    }
    return levels;
  }

  // ---- main entry -------------------------------------------------------
  function analyze(cs, override) {
    const cfg = Object.assign({}, DEFAULTS, override || {});
    const atr = computeATR(cs, cfg.atrPeriod);
    const untouched = cfg.targetMode === 'untouched';
    const scanCfg = untouched ? Object.assign({}, cfg, { minRR: 0 }) : cfg; // untouched mode sets its own target, so judge R:R afterwards
    let signals = [];
    let zones = [];
    let pdLevels = [];

    if (cfg.useZones) {
      zones = cfg.zoneMode === 'candles' ? findZones(cs, atr, cfg) : findSwingZones(cs, atr, cfg);
      for (const z of zones) {
        z.type = 'zone';
        const end = z.activeFrom + cfg.zoneMaxAge;
        z.endIdx = Math.min(end, cs.length - 1);
        signals.push(...scanLevel(cs, atr, z, z.activeFrom, end, scanCfg, cfg.zoneWickEntry));
      }
    }
    if (cfg.usePrevDay) {
      pdLevels = prevDayLevels(cs, cfg);
      for (const lv of pdLevels) signals.push(...scanLevel(cs, atr, lv, lv.from, lv.to, scanCfg, true));
    }

    if (untouched) {
      const levels = buildTargetLevels(cs, cfg);
      signals = signals.map((x) => retarget(x, levels, cfg)).filter(Boolean);
    }
    signals.sort((a, b) => a.idx - b.idx);
    for (const s of signals) s.outcome = simulate(cs, s, cfg.breakEvenPts);
    return { cfg, atr, zones, pdLevels, signals, stats: summarize(signals) };
  }

  function summarize(signals) {
    const blank = () => ({ trades: 0, wins: 0, losses: 0, be: 0, open: 0, winRate: null, totalR: 0, avgR: null });
    const by = { all: blank(), M1: blank(), M2: blank(), M3: blank() };
    for (const s of signals) {
      for (const key of ['all', s.model]) {
        const b = by[key];
        b.trades++;
        if (s.outcome.result === 'win') {
          b.wins++;
          b.totalR += s.outcome.r;
        } else if (s.outcome.result === 'loss') {
          b.losses++;
          b.totalR -= 1;
        } else if (s.outcome.result === 'be') b.be++;
        else b.open++;
      }
    }
    for (const k of Object.keys(by)) {
      const b = by[k];
      const closed = b.wins + b.losses + b.be;
      b.winRate = closed ? b.wins / closed : null;
      b.avgR = closed ? b.totalR / closed : null;
    }
    return by;
  }

  function sizing(entry, stop, balance, riskPct) {
    const riskAmount = (balance * riskPct) / 100;
    return { riskAmount, stopDistance: Math.abs(entry - stop) };
  }

  // group lower-timeframe candles into bars of `hours` hours (e.g. 1H -> 4H)
  function resample(cs, hours, offsetHours) {
    const size = hours * 3600000;
    const off = (offsetHours || 0) * 3600000;
    const out = [];
    let cur = null;
    for (const c of cs) {
      const k = Math.floor((c.t - off) / size);
      if (!cur || cur.k !== k) {
        cur = { k, t: k * size + off, o: c.o, h: c.h, l: c.l, c: c.c };
        out.push(cur);
      } else {
        if (c.h > cur.h) cur.h = c.h;
        if (c.l < cur.l) cur.l = c.l;
        cur.c = c.c;
      }
    }
    return out.map(({ t, o, h, l, c }) => ({ t, o, h, l, c }));
  }

  return { DEFAULTS, analyze, simulate, summarize, sizing, resample, findZones, findSwingZones, computeATR, prevDayLevels };
});
