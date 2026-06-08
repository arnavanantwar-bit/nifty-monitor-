#!/usr/bin/env node
/**
 * PIVOT BACKTEST — Arnav's NIFTY Intraday Options Strategy (corrected)
 * 65 trading days, Feb 23 – May 22 2026. Unbiased, no post-hoc tuning.
 *
 * ── TRADE 1 — Buy PE at R1 Rejection ─────────────────────────────────────────
 *   Trigger : first 5-min candle whose HIGH is within 20 pts of R1, AND < R2
 *   Entry   : next candle open after that touch candle
 *   Stop    : any candle HIGH crosses above R2 (bearish thesis failed)
 *   Target1 : NIFTY 5-min CLOSE at or below Pivot (50% exit, carry remainder)
 *   Target2 : NIFTY 5-min CLOSE at or below S1 (remaining 50% exit)
 *   Auto-SQ : 3:20 PM candle close
 *
 * ── TRADE 2 — Buy CE at S1 Bounce ────────────────────────────────────────────
 *   Gap guard: NIFTY open must be ≥ S1 (no gap-down-below-S1 entries)
 *   Trigger : first candle whose LOW is within 20 pts of S1, AND > S2
 *   Entry   : next candle open after that touch candle
 *   Stop    : any candle LOW crosses below S2
 *   Target1 : NIFTY 5-min CLOSE at or above Pivot (50% exit)
 *   Target2 : NIFTY 5-min CLOSE at or above R1 (remaining 50%)
 *   Auto-SQ : 3:20 PM candle close
 *
 * ── TRADE 3 — Buy CE on Gap-Up Above R2 (NEW RULE being tested) ──────────────
 *   Trigger : NIFTY first candle open > R2 (gap-up confirmation)
 *   Entry   : 9:20 candle open (second candle of session)
 *   Stop    : 20 NIFTY pts below entry (R2 support fails)
 *   Target  : 40 NIFTY pts above entry (1:2 R:R, fixed)
 *   Time SQ : 12:00 PM (morning momentum play only)
 *
 * ── Priority rules ────────────────────────────────────────────────────────────
 *   • Gap-up above R2     → Trade 3 only (CE)
 *   • Gap-down below S1   → No trade (all setups excluded)
 *   • Normal day          → Trade 1 and Trade 2 both eligible, first touch wins
 *   • Expiry day (Thu)    → Flagged; delta-approx P&L is conservative on these
 *   • Qty                 : 2 lots × 65 = 130 for all trades
 *   • Conservative        : if stop and target triggered in same candle, stop wins
 */

const { KiteConnect } = require('./node_modules/kiteconnect/dist/lib/index.js');
const fs = require('fs');

const config = JSON.parse(fs.readFileSync('./kite-config.json', 'utf8'));
const kc = new KiteConnect({ api_key: config.api_key });
kc.setAccessToken(config.access_token);

const QTY           = 2 * 65;   // 130
const TOUCH_TOL     = 20;       // pts — "within 20 pts of level" = valid touch
const SCAN_CUTOFF   = '14:30';  // stop scanning for new signals after this
const SQUAREOFF_T   = '15:20';  // MIS auto-squareoff time
const T3_STOP_PTS   = 20;
const T3_TARGET_PTS = 40;

function toIST(date) {
  return new Date(date).toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false
  });
}

function estimatePremiumPnL(niftyMovePts) {
  if (niftyMovePts >= 0) {
    const avgDelta = 0.50 + Math.min(niftyMovePts * 0.0012, 0.22);
    return niftyMovePts * avgDelta;
  } else {
    const avgDelta = 0.50 - Math.min(Math.abs(niftyMovePts) * 0.0008, 0.15);
    return niftyMovePts * Math.max(avgDelta, 0.35);
  }
}

function pnlCalc(niftyMove, qty) {
  return Math.round(estimatePremiumPnL(niftyMove) * qty);
}

function getTradingDays(n, endDate) {
  const days = [];
  const d = new Date(endDate);
  while (days.length < n) {
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) days.unshift(d.toISOString().slice(0, 10));
    d.setDate(d.getDate() - 1);
  }
  return days;
}

function calcPivots(prev) {
  const P  = (prev.high + prev.low + prev.close) / 3;
  const R1 = 2 * P - prev.low;
  const R2 = P + (prev.high - prev.low);
  const S1 = 2 * P - prev.high;
  const S2 = P - (prev.high - prev.low);
  return { P, R1, R2, S1, S2 };
}

function isExpiry(dateStr) { return new Date(dateStr).getDay() === 4; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── Trade 3 walk: fixed stop/target in NIFTY pts ──────────────────────────────
function walkT3(candles, entryIdx, entryNifty) {
  let exitNifty = null, exitTime = '', exitReason = '';
  for (let j = entryIdx; j < candles.length; j++) {
    const c    = candles[j];
    const time = toIST(c.date);
    if (time >= '12:00') { exitNifty = c.open; exitTime = time; exitReason = 'time_12pm'; break; }
    // Conservative: stop before target
    if ((entryNifty - c.low) >= T3_STOP_PTS)   { exitNifty = entryNifty - T3_STOP_PTS;   exitTime = time; exitReason = 'stop';   break; }
    if ((c.high - entryNifty) >= T3_TARGET_PTS) { exitNifty = entryNifty + T3_TARGET_PTS; exitTime = time; exitReason = 'target'; break; }
    if (j === candles.length - 1) { exitNifty = c.close; exitTime = time; exitReason = 'eod'; }
  }
  const rawMove = exitNifty - entryNifty; // CE = bullish
  return { exitNifty: exitNifty.toFixed(1), exitTime, exitReason, pnl: pnlCalc(rawMove, QTY) };
}

// ── Trade 1/2 walk: level-based stop and targets ──────────────────────────────
// direction: -1 = PE (Trade 1), +1 = CE (Trade 2)
// stopLevel : absolute NIFTY price (R2 for T1, S2 for T2)
// tgt1Level : Pivot (for both)
// tgt2Level : S1 for T1, R1 for T2
function walkPivotTrade(candles, entryIdx, entryNifty, direction, stopLevel, tgt1Level, tgt2Level) {
  let t1hit = false, t1exitNifty = 0, t1time = '';
  let exitNifty = null, exitTime = '', exitReason = '';

  for (let j = entryIdx; j < candles.length; j++) {
    const c    = candles[j];
    const time = toIST(c.date);

    // Auto-squareoff at 3:20 PM
    if (time >= SQUAREOFF_T) {
      exitNifty  = c.close;
      exitTime   = time;
      exitReason = 'auto_squareoff';
      break;
    }

    // Stop: conservative — check before target
    const stopHit = direction === -1
      ? c.high >= stopLevel   // PE: NIFTY rallied to R2
      : c.low  <= stopLevel;  // CE: NIFTY dropped to S2

    if (stopHit) {
      exitNifty  = stopLevel;
      exitTime   = time;
      exitReason = 'stop';
      break;
    }

    // Target 1 check (Pivot)
    if (!t1hit) {
      const tgt1hit = direction === -1
        ? c.close <= tgt1Level   // PE: closed below Pivot
        : c.close >= tgt1Level;  // CE: closed above Pivot
      if (tgt1hit) {
        t1hit       = true;
        t1exitNifty = tgt1Level;
        t1time      = time;
        // Don't break — carry half, look for Target 2
      }
    }

    // Target 2 check (S1 for T1, R1 for T2)
    if (t1hit) {
      const tgt2hit = direction === -1
        ? c.close <= tgt2Level
        : c.close >= tgt2Level;
      if (tgt2hit) {
        exitNifty  = tgt2Level;
        exitTime   = time;
        exitReason = 'target2';
        break;
      }
    }

    if (j === candles.length - 1) {
      exitNifty  = c.close;
      exitTime   = time;
      exitReason = 'eod';
    }
  }

  // If T1 hit but T2 never hit: 50% at T1, 50% at final exit
  let pnl;
  if (t1hit && exitReason !== 'stop') {
    const t1move   = direction * (t1exitNifty - entryNifty);
    const halfMove = direction * (exitNifty - entryNifty);
    pnl = Math.round(
      estimatePremiumPnL(t1move)   * (QTY / 2) +
      estimatePremiumPnL(halfMove) * (QTY / 2)
    );
    if (exitReason === 'target2') exitReason = 'target1+target2';
    else exitReason = 'target1+' + exitReason;
  } else {
    const rawMove = direction * (exitNifty - entryNifty);
    pnl = pnlCalc(rawMove, QTY);
  }

  return {
    exitNifty: exitNifty?.toFixed(1), exitTime, exitReason, pnl,
    t1hit, t1time, t1nifty: t1hit ? t1exitNifty.toFixed(1) : null
  };
}

// ── Per-day backtest ──────────────────────────────────────────────────────────
async function backtestDay(date, candles, pivots) {
  if (!candles || candles.length < 4) return { date, type: 'no_data', pnl: 0 };

  const { P, R1, R2, S1, S2 } = pivots;
  const open   = candles[0].open;
  const expiry = isExpiry(date);

  // ── TRADE 3: Gap-up above R2 ───────────────────────────────────────────────
  if (open > R2) {
    const entryCandle = candles[1]; // 9:20 candle
    if (!entryCandle) return { date, type: 'no_data', pnl: 0 };
    const entryNifty = entryCandle.open;
    const entryTime  = toIST(entryCandle.date);
    const walk = walkT3(candles, 1, entryNifty);
    return {
      date, type: 'trade3', signal: 'CE_gap_R2',
      open: open.toFixed(1), R2: R2.toFixed(1), R1: R1.toFixed(1),
      P: P.toFixed(1), S1: S1.toFixed(1), S2: S2.toFixed(1),
      expiry, entryNifty: entryNifty.toFixed(1), entryTime,
      stopPts: T3_STOP_PTS, targetPts: T3_TARGET_PTS, ...walk
    };
  }

  // ── Skip: gap-down below S1 ────────────────────────────────────────────────
  if (open < S1) {
    return {
      date, type: 'skip_gap_down', pnl: 0,
      open: open.toFixed(1), S1: S1.toFixed(1)
    };
  }

  // ── Normal session: scan for Trade 1 (PE at R1) and Trade 2 (CE at S1) ─────
  let t1idx = -1, t2idx = -1;

  for (let i = 0; i < candles.length; i++) {
    const c    = candles[i];
    const time = toIST(c.date);
    if (time >= SCAN_CUTOFF) break;

    // Trade 1 trigger: high touches R1 zone, hasn't broken R2
    if (t1idx === -1 && c.high >= (R1 - TOUCH_TOL) && c.high < R2) t1idx = i;

    // Trade 2 trigger: low touches S1 zone, hasn't broken S2, and open was above S1
    if (t2idx === -1 && open >= S1 && c.low <= (S1 + TOUCH_TOL) && c.low > S2) t2idx = i;
  }

  // Take whichever fires first; if same candle take T1 (PE/R1 is higher-conviction)
  const activeTrade = (t1idx !== -1 && (t2idx === -1 || t1idx <= t2idx))
    ? 'trade1'
    : (t2idx !== -1 ? 'trade2' : null);

  if (!activeTrade) {
    return {
      date, type: 'no_signal', pnl: 0,
      open: open.toFixed(1), R2: R2.toFixed(1), R1: R1.toFixed(1),
      P: P.toFixed(1), S1: S1.toFixed(1), S2: S2.toFixed(1),
    };
  }

  if (activeTrade === 'trade1') {
    const eIdx = t1idx + 1;
    if (eIdx >= candles.length) return { date, type: 'no_data', pnl: 0 };
    const eNifty = candles[eIdx].open;
    const eTime  = toIST(candles[eIdx].date);
    if (eNifty >= R2) return { date, type: 'skip_levels', pnl: 0, note: 'entry already above R2' };
    if (eNifty <= P)  return { date, type: 'skip_levels', pnl: 0, note: 'entry already at or below Pivot — no room' };
    const walk = walkPivotTrade(candles, eIdx, eNifty, -1, R2, P, S1);
    return {
      date, type: 'trade1', signal: 'PE_R1',
      open: open.toFixed(1), R2: R2.toFixed(1), R1: R1.toFixed(1),
      P: P.toFixed(1), S1: S1.toFixed(1), S2: S2.toFixed(1),
      expiry, touchCandle: toIST(candles[t1idx].date),
      touchHigh: candles[t1idx].high.toFixed(1),
      entryNifty: eNifty.toFixed(1), entryTime: eTime,
      stopAt: R2.toFixed(1), tgt1At: P.toFixed(1), tgt2At: S1.toFixed(1),
      ...walk
    };
  }

  // trade2
  const eIdx = t2idx + 1;
  if (eIdx >= candles.length) return { date, type: 'no_data', pnl: 0 };
  const eNifty = candles[eIdx].open;
  const eTime  = toIST(candles[eIdx].date);
  if (eNifty <= S2) return { date, type: 'skip_levels', pnl: 0, note: 'entry below S2' };
  if (eNifty >= P)  return { date, type: 'skip_levels', pnl: 0, note: 'entry above Pivot — no room' };
  const walk = walkPivotTrade(candles, eIdx, eNifty, +1, S2, P, R1);
  return {
    date, type: 'trade2', signal: 'CE_S1',
    open: open.toFixed(1), R2: R2.toFixed(1), R1: R1.toFixed(1),
    P: P.toFixed(1), S1: S1.toFixed(1), S2: S2.toFixed(1),
    expiry, touchCandle: toIST(candles[t2idx].date),
    touchLow: candles[t2idx].low.toFixed(1),
    entryNifty: eNifty.toFixed(1), entryTime: eTime,
    stopAt: S2.toFixed(1), tgt1At: P.toFixed(1), tgt2At: R1.toFixed(1),
    ...walk
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function run() {
  const BACKTEST_DAYS = 65;
  const END_DATE = '2026-05-22';
  const tradingDays = getTradingDays(BACKTEST_DAYS, END_DATE);

  console.log(`\nPIVOT BACKTEST — ${tradingDays[0]} to ${tradingDays[tradingDays.length-1]}`);
  console.log(`Trades: PE@R1 rejection | CE@S1 bounce (gap guard) | CE@gap-up-R2 (NEW)`);
  console.log(`Qty: ${QTY} (2 lots × 65) | Touch tolerance: ±${TOUCH_TOL} pts\n`);

  // Fetch daily OHLC for pivot calculations (need extra days for look-back)
  console.log('Fetching daily OHLC for pivot level history...');
  const extraStart = new Date(tradingDays[0]);
  extraStart.setDate(extraStart.getDate() - 14);
  const dailyHist = await kc.getHistoricalData(256265, 'day', extraStart.toISOString().slice(0, 10), END_DATE);
  const dailyMap  = {};
  dailyHist.forEach(d => {
    const dk = d.date.toISOString ? d.date.toISOString().slice(0, 10) : String(d.date).slice(0, 10);
    dailyMap[dk] = { open: d.open, high: d.high, low: d.low, close: d.close };
  });

  // Helper: get previous trading day from dailyMap
  function getPrevOHLC(dateStr) {
    const keys = Object.keys(dailyMap).filter(k => k < dateStr).sort();
    if (!keys.length) return null;
    return dailyMap[keys[keys.length - 1]];
  }

  console.log(`Got ${Object.keys(dailyMap).length} daily bars.\n`);
  console.log('Fetching 5-min intraday data per day...\n');

  const results = [];
  for (const date of tradingDays) {
    process.stdout.write(`  ${date} `);
    try {
      const prev = getPrevOHLC(date);
      if (!prev) { console.log('—  (no prev OHLC)'); results.push({ date, type: 'no_data', pnl: 0 }); continue; }
      const pivots  = calcPivots(prev);
      const candles = await kc.getHistoricalData(256265, '5minute', date, date);
      const r       = await backtestDay(date, candles, pivots);
      results.push(r);

      const P = pivots;
      let tag = '';
      if (r.type === 'trade1') {
        tag = `${r.pnl >= 0 ? '✅' : '❌'} PE@R1  ₹${r.pnl}  [${r.exitReason}]  R1:${P.R1.toFixed(0)} P:${P.P.toFixed(0)} S1:${P.S1.toFixed(0)}`;
      } else if (r.type === 'trade2') {
        tag = `${r.pnl >= 0 ? '✅' : '❌'} CE@S1  ₹${r.pnl}  [${r.exitReason}]  S1:${P.S1.toFixed(0)} P:${P.P.toFixed(0)} R1:${P.R1.toFixed(0)}`;
      } else if (r.type === 'trade3') {
        tag = `${r.pnl >= 0 ? '✅' : '❌'} CE@R2+ ₹${r.pnl}  [${r.exitReason}]  open:${r.open} R2:${P.R2.toFixed(0)}${r.expiry ? ' ⚡EXPIRY' : ''}`;
      } else if (r.type === 'skip_gap_down') {
        tag = `—  (gap-down below S1:${P.S1.toFixed(0)}, open:${r.open})`;
      } else if (r.type === 'no_signal') {
        tag = `—  (no touch — H:${candles?.reduce((m,c)=>Math.max(m,c.high),-Infinity).toFixed(0)} L:${candles?.reduce((m,c)=>Math.min(m,c.low),Infinity).toFixed(0)} R1:${P.R1.toFixed(0)} S1:${P.S1.toFixed(0)})`;
      } else {
        tag = `—  (${r.type}${r.note ? ': '+r.note : ''})`;
      }
      console.log(tag);
    } catch (e) {
      results.push({ date, type: 'error', pnl: 0, error: e.message });
      console.log(`ERR: ${e.message}`);
    }
    await sleep(350);
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  const trades    = results.filter(r => ['trade1','trade2','trade3'].includes(r.type));
  const t1days    = results.filter(r => r.type === 'trade1');
  const t2days    = results.filter(r => r.type === 'trade2');
  const t3days    = results.filter(r => r.type === 'trade3');
  const wins      = trades.filter(r => r.pnl > 0);
  const losses    = trades.filter(r => r.pnl <= 0);
  const noSignal  = results.filter(r => r.type === 'no_signal').length;
  const gapDown   = results.filter(r => r.type === 'skip_gap_down').length;
  const skipLevel = results.filter(r => r.type === 'skip_levels').length;
  const totalPnL  = trades.reduce((s, r) => s + r.pnl, 0);
  const winRate   = trades.length ? (wins.length / trades.length * 100).toFixed(1) : 0;

  const exits = {};
  trades.forEach(r => {
    exits[r.exitReason] = exits[r.exitReason] || { n: 0, pnl: 0 };
    exits[r.exitReason].n++;
    exits[r.exitReason].pnl += r.pnl;
  });

  let peak = 0, cumPnL = 0, maxDD = 0;
  trades.forEach(r => { cumPnL += r.pnl; peak = Math.max(peak, cumPnL); maxDD = Math.max(maxDD, peak - cumPnL); });

  let maxConsec = 0, curr = 0;
  trades.forEach(r => { r.pnl <= 0 ? (curr++, maxConsec = Math.max(maxConsec, curr)) : (curr = 0); });

  const avgWin  = wins.length   ? Math.round(wins.reduce((s,r)=>s+r.pnl,0)   / wins.length)   : 0;
  const avgLoss = losses.length ? Math.round(losses.reduce((s,r)=>s+r.pnl,0) / losses.length) : 0;
  const rr      = avgLoss ? Math.abs(avgWin / avgLoss).toFixed(2) : 'N/A';

  const expiryTrades = trades.filter(r => r.expiry);
  const expiryPnL    = expiryTrades.reduce((s,r)=>s+r.pnl,0);

  console.log('\n══════════════════════════════════════════════════════════════════');
  console.log('  PIVOT BACKTEST RESULTS (unbiased, delta-approximated P&L)');
  console.log('══════════════════════════════════════════════════════════════════\n');
  console.log(`Days in sample        : ${results.length}`);
  console.log(`Trade 1 (PE@R1)       : ${t1days.length} days`);
  console.log(`Trade 2 (CE@S1)       : ${t2days.length} days`);
  console.log(`Trade 3 (CE@gap-R2)   : ${t3days.length} days  ← new rule`);
  console.log(`No signal             : ${noSignal} days`);
  console.log(`Gap-down skipped      : ${gapDown} days`);
  console.log(`Level-skip            : ${skipLevel} days`);
  console.log('');
  console.log(`Total trades          : ${trades.length}  (${(trades.length/results.length*100).toFixed(0)}% of days)`);
  console.log(`Win rate              : ${winRate}%  (${wins.length}W / ${losses.length}L)`);
  console.log(`Avg winner            : ₹${avgWin}`);
  console.log(`Avg loser             : ₹${avgLoss}`);
  console.log(`Realised R:R          : 1 : ${rr}`);
  console.log('');
  console.log(`Total P&L             : ₹${totalPnL.toLocaleString()}`);
  console.log(`Avg P&L per trade     : ₹${trades.length ? Math.round(totalPnL/trades.length) : 0}`);
  console.log(`Avg P&L per calendar  : ₹${Math.round(totalPnL/results.length)}`);
  console.log(`Max drawdown          : ₹${maxDD.toLocaleString()}`);
  console.log(`Max consec losses     : ${maxConsec}`);
  console.log('');
  console.log(`Expiry-day trades     : ${expiryTrades.length} | P&L: ₹${expiryPnL.toLocaleString()} (estimate low — real premiums move 2–4×)`);
  console.log('');
  console.log('Exit breakdown:');
  Object.entries(exits).sort((a,b)=>b[1].n-a[1].n).forEach(([k, v]) => {
    console.log(`  ${k.padEnd(20)} : ${v.n} trades | ₹${v.pnl.toLocaleString()} total`);
  });

  // Per-trade type breakdown
  const tSum = (arr) => ({ trades: arr.length, wins: arr.filter(r=>r.pnl>0).length, pnl: arr.reduce((s,r)=>s+r.pnl,0) });
  console.log('\nBy trade type:');
  [['Trade 1 PE@R1 ', t1days], ['Trade 2 CE@S1 ', t2days], ['Trade 3 CE@R2+', t3days]].forEach(([label, arr]) => {
    const s = tSum(arr);
    console.log(`  ${label} : ${s.trades} trades | ${s.trades ? (s.wins/s.trades*100).toFixed(0)+'%' : 'N/A'} WR | ₹${s.pnl.toLocaleString()} total`);
  });

  console.log('');
  console.log('NOTE: P&L is delta-approximated (ATM Δ=0.50 + gamma adjustment). Excludes');
  console.log('      theta decay (~5-10% optimistic) and IV changes. Expiry days under-estimated.');
  console.log('      Validate with real Kite option prices before live deployment.');
  console.log('\n══════════════════════════════════════════════════════════════════\n');

  fs.writeFileSync('./backtest-pivot-results.json', JSON.stringify(results, null, 2));
  console.log('Full results → backtest-pivot-results.json\n');
}

run().catch(console.error);
