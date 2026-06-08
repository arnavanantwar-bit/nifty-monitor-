#!/usr/bin/env node
/**
 * ORMS-ATR Backtest — Opening Range Momentum Scalp (ATR-Adaptive)
 * Same logic as backtest-orms.cjs but all thresholds scale daily with ATR.
 *
 * Motivation: Feb–May 2026 NIFTY regime has median OR width of ~131 pts.
 * The fixed 90-pt OR_SKIP threshold caused 0 trades in 65 days.
 * ATR-scaling makes the strategy regime-agnostic without any post-hoc tuning.
 *
 * ATR baseline  : 80 pts (the "normal" NIFTY ATR this strategy was sized for)
 * ATR period    : 20 trading days (daily TR = High - Low)
 * Scaling rule  : param_today = param_base × (ATR_today / ATR_baseline)
 *
 * All logic otherwise identical to the original unbiased backtest.
 */

const { KiteConnect } = require('./node_modules/kiteconnect/dist/lib/index.js');
const fs = require('fs');

const config = JSON.parse(fs.readFileSync('./kite-config.json', 'utf8'));
const kc = new KiteConnect({ api_key: config.api_key });
kc.setAccessToken(config.access_token);

// ── BASE PARAMETERS at ATR = ATR_BASELINE ─────────────────────────────────────
const BASE = {
  ATR_BASELINE   : 80,   // pts — "normal" NIFTY ATR
  ATR_PERIOD     : 20,   // rolling days
  OR_CANDLES     : 3,    // first 3 × 5-min candles = 9:15–9:25 (15-min OR)
  VOL_MULTIPLIER : 1.3,  // breakout candle volume must be 1.3× OR avg
  ENTRY_CUTOFF   : '10:30',
  TIME_STOP      : '12:00',
  TARGET_PTS     : 40,   // NIFTY pts at baseline → scales with ATR
  STOP_PTS       : 20,   // NIFTY pts at baseline → scales with ATR (1:2 R:R preserved)
  OR_MIN         : 10,   // at baseline; skip days with very tight ORs
  OR_MAX_FULL    : 60,   // at baseline; use 2 lots when OR < this
  OR_MAX_HALF    : 90,   // at baseline; use 1 lot when OR between full and half
  OR_SKIP        : 120,  // at baseline; skip when OR too explosive (1.5× OR_MAX_HALF)
  LOTS           : 2,
  LOT_SIZE       : 65,
};
// ─────────────────────────────────────────────────────────────────────────────

const QTY_FULL = BASE.LOTS * BASE.LOT_SIZE;   // 130
const QTY_HALF = 1 * BASE.LOT_SIZE;            // 65

function scale(base, ratio) { return Math.round(base * ratio * 10) / 10; }

function getDayParams(atr) {
  const r = atr / BASE.ATR_BASELINE;
  return {
    OR_MIN      : scale(BASE.OR_MIN,      r),
    OR_MAX_FULL : scale(BASE.OR_MAX_FULL, r),
    OR_MAX_HALF : scale(BASE.OR_MAX_HALF, r),
    OR_SKIP     : scale(BASE.OR_SKIP,     r),
    TARGET_PTS  : scale(BASE.TARGET_PTS,  r),
    STOP_PTS    : scale(BASE.STOP_PTS,    r),
    atr         : Math.round(atr * 10) / 10,
    atrRatio    : r.toFixed(2),
  };
}

function toIST(date) {
  return new Date(date).toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false
  });
}

function calcVWAP(candles, upTo) {
  let tvp = 0, vol = 0;
  for (let i = 0; i <= upTo; i++) {
    const c = candles[i];
    tvp += ((c.high + c.low + c.close) / 3) * c.volume;
    vol += c.volume;
  }
  return vol > 0 ? tvp / vol : 0;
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

// Returns N trading days ending on endDate (inclusive), as 'YYYY-MM-DD' strings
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

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── Pre-fetch daily OHLC for ATR calculation ──────────────────────────────────
async function fetchDailyOHLC(nDays) {
  // Need nDays + ATR_PERIOD extra days to have enough history on day 1
  const total  = nDays + BASE.ATR_PERIOD + 5; // small buffer for weekends
  const endDate = '2026-05-24';
  const start   = new Date(endDate);
  start.setDate(start.getDate() - total * 2); // calendar days buffer
  const fromStr = start.toISOString().slice(0, 10);
  const hist    = await kc.getHistoricalData(256265, 'day', fromStr, endDate);
  return hist.map(d => ({
    date  : d.date.toISOString ? d.date.toISOString().slice(0, 10) : String(d.date).slice(0, 10),
    high  : d.high,
    low   : d.low,
    close : d.close,
    tr    : d.high - d.low,   // True Range (simplified — NIFTY gaps are small)
  }));
}

function computeATR(daily, asOfDateStr) {
  // Find the most recent ATR_PERIOD days ending strictly before asOfDateStr
  const idx = daily.findIndex(d => d.date >= asOfDateStr);
  const end  = idx === -1 ? daily.length : idx;   // exclusive upper bound
  const slice = daily.slice(Math.max(0, end - BASE.ATR_PERIOD), end);
  if (slice.length < 5) return BASE.ATR_BASELINE;  // fallback
  return slice.reduce((s, d) => s + d.tr, 0) / slice.length;
}

// ── Per-day backtest ──────────────────────────────────────────────────────────
async function backtestDay(date, P) {
  const candles = await kc.getHistoricalData(256265, '5minute', date, date);
  if (!candles || candles.length < 8) return { date, type: 'no_data', pnl: 0, signal: '-' };

  const orC    = candles.slice(0, BASE.OR_CANDLES);
  const OR_H   = Math.max(...orC.map(c => c.high));
  const OR_L   = Math.min(...orC.map(c => c.low));
  const OR_W   = OR_H - OR_L;
  const orVolAvg = orC.reduce((s, c) => s + c.volume, 0) / BASE.OR_CANDLES;

  if (OR_W < P.OR_MIN)   return { date, type: 'skip_tight_or',  OR_W: OR_W.toFixed(1), pnl: 0, signal: '-', atr: P.atr, atrRatio: P.atrRatio };
  if (OR_W > P.OR_SKIP)  return { date, type: 'skip_wide_or',   OR_W: OR_W.toFixed(1), pnl: 0, signal: '-', atr: P.atr, atrRatio: P.atrRatio };

  const qty = OR_W > P.OR_MAX_FULL ? QTY_HALF : QTY_FULL;

  let signal = null, entryIdx = -1;
  for (let i = BASE.OR_CANDLES; i < candles.length - 1; i++) {
    const c    = candles[i];
    const time = toIST(c.date);
    if (time >= BASE.ENTRY_CUTOFF) break;
    const volOk = c.volume > orVolAvg * BASE.VOL_MULTIPLIER;
    const vwap  = calcVWAP(candles, i);
    if (!signal && c.close > OR_H && volOk && c.close > vwap) { signal = 'CE'; entryIdx = i + 1; break; }
    if (!signal && c.close < OR_L && volOk && c.close < vwap) { signal = 'PE'; entryIdx = i + 1; break; }
  }

  if (!signal || entryIdx >= candles.length) {
    return { date, type: 'no_signal', OR_H: OR_H.toFixed(1), OR_L: OR_L.toFixed(1),
             OR_W: OR_W.toFixed(1), pnl: 0, signal: '-', atr: P.atr, atrRatio: P.atrRatio };
  }

  const entryCandle = candles[entryIdx];
  const entryNifty  = entryCandle.open;
  const entryTime   = toIST(entryCandle.date);

  let exitReason = 'eod', exitNifty = candles[candles.length - 1].close, exitTime = '';

  for (let j = entryIdx; j < candles.length; j++) {
    const c    = candles[j];
    const time = toIST(c.date);

    if (time >= BASE.TIME_STOP) {
      exitNifty = c.open; exitTime = time; exitReason = 'time_12pm'; break;
    }

    if (signal === 'CE') {
      if (entryNifty - c.low   >= P.STOP_PTS)   { exitNifty = entryNifty - P.STOP_PTS;   exitTime = time; exitReason = 'stop';   break; }
      if (c.high  - entryNifty >= P.TARGET_PTS)  { exitNifty = entryNifty + P.TARGET_PTS; exitTime = time; exitReason = 'target'; break; }
    }
    if (signal === 'PE') {
      if (c.high  - entryNifty >= P.STOP_PTS)   { exitNifty = entryNifty + P.STOP_PTS;   exitTime = time; exitReason = 'stop';   break; }
      if (entryNifty - c.low   >= P.TARGET_PTS)  { exitNifty = entryNifty - P.TARGET_PTS; exitTime = time; exitReason = 'target'; break; }
    }

    if (j === candles.length - 1) { exitNifty = c.close; exitTime = time; exitReason = 'eod'; }
  }

  const rawNiftyMove = signal === 'CE' ? (exitNifty - entryNifty) : (entryNifty - exitNifty);
  const premiumMove  = estimatePremiumPnL(rawNiftyMove);
  const pnl          = Math.round(premiumMove * qty);

  return {
    date, type: 'trade', signal,
    OR_H: OR_H.toFixed(1), OR_L: OR_L.toFixed(1), OR_W: OR_W.toFixed(1),
    qty, atr: P.atr, atrRatio: P.atrRatio,
    target: P.TARGET_PTS.toFixed(1), stop: P.STOP_PTS.toFixed(1),
    entryNifty: entryNifty.toFixed(1), entryTime,
    exitNifty: exitNifty.toFixed(1), exitTime,
    niftyMove: rawNiftyMove.toFixed(1), premiumMove: premiumMove.toFixed(1),
    exitReason, pnl
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function run() {
  const BACKTEST_DAYS = 65;
  const tradingDays = getTradingDays(BACKTEST_DAYS, '2026-05-24');

  console.log(`\nORMS-ATR Backtest — ${tradingDays[0]} to ${tradingDays[tradingDays.length-1]}`);
  console.log(`ATR baseline: ${BASE.ATR_BASELINE} pts | ATR period: ${BASE.ATR_PERIOD} days`);
  console.log(`Base params: OR=3c | Vol=1.3x | Target=${BASE.TARGET_PTS}pts | Stop=${BASE.STOP_PTS}pts | CutOff=${BASE.ENTRY_CUTOFF} | TimeStop=${BASE.TIME_STOP}`);
  console.log(`Fetching daily OHLC for ATR history...`);

  const dailyOHLC = await fetchDailyOHLC(BACKTEST_DAYS);
  console.log(`Got ${dailyOHLC.length} daily bars (${dailyOHLC[0].date} → ${dailyOHLC[dailyOHLC.length-1].date})`);
  console.log(`\nFetching ${tradingDays.length} days of NIFTY 5-min data...\n`);

  const results = [];
  for (const date of tradingDays) {
    process.stdout.write(`  ${date} `);
    try {
      const atr = computeATR(dailyOHLC, date);
      const P   = getDayParams(atr);
      process.stdout.write(`[ATR:${P.atr} ×${P.atrRatio} | T:${P.TARGET_PTS} SL:${P.STOP_PTS} Skip>${P.OR_SKIP}] `);
      const r   = await backtestDay(date, P);
      results.push(r);
      const tag = r.type === 'trade'
        ? (r.pnl > 0 ? `✅ ${r.signal} ₹${r.pnl}` : `❌ ${r.signal} ₹${r.pnl}`)
        : `—  (${r.type}${r.OR_W ? ' OR:'+r.OR_W : ''})`;
      console.log(tag);
    } catch (e) {
      results.push({ date, type: 'error', pnl: 0, signal: '-', error: e.message });
      console.log(`ERR: ${e.message}`);
    }
    await sleep(350);
  }

  // ── Summary ──────────────────────────────────────────────────────────────────
  const trades   = results.filter(r => r.type === 'trade');
  const wins     = trades.filter(r => r.pnl > 0);
  const losses   = trades.filter(r => r.pnl <= 0);
  const noSignal = results.filter(r => r.type === 'no_signal').length;
  const skipped  = results.filter(r => r.type?.startsWith('skip')).length;
  const skipTight = results.filter(r => r.type === 'skip_tight_or').length;
  const skipWide  = results.filter(r => r.type === 'skip_wide_or').length;
  const totalPnL = trades.reduce((s, r) => s + r.pnl, 0);
  const winRate  = trades.length ? (wins.length / trades.length * 100).toFixed(1) : 0;

  const exits = {};
  trades.forEach(r => {
    exits[r.exitReason] = exits[r.exitReason] || { n: 0, pnl: 0 };
    exits[r.exitReason].n++; exits[r.exitReason].pnl += r.pnl;
  });

  let peak = 0, cumPnL = 0, maxDD = 0;
  trades.forEach(r => { cumPnL += r.pnl; peak = Math.max(peak, cumPnL); maxDD = Math.max(maxDD, peak - cumPnL); });

  let maxConsec = 0, currConsec = 0;
  trades.forEach(r => { r.pnl <= 0 ? (currConsec++, maxConsec = Math.max(maxConsec, currConsec)) : (currConsec = 0); });

  const avgWin  = wins.length   ? Math.round(wins.reduce((s,r)=>s+r.pnl,0)   / wins.length)   : 0;
  const avgLoss = losses.length ? Math.round(losses.reduce((s,r)=>s+r.pnl,0) / losses.length) : 0;
  const rr      = avgLoss ? Math.abs(avgWin / avgLoss).toFixed(2) : 'N/A';

  // ATR distribution
  const atrs = results.filter(r => r.atr).map(r => r.atr).sort((a,b)=>a-b);
  const medATR = atrs.length ? atrs[Math.floor(atrs.length/2)].toFixed(1) : 'N/A';
  const minATR = atrs.length ? Math.min(...atrs).toFixed(1) : 'N/A';
  const maxATR = atrs.length ? Math.max(...atrs).toFixed(1) : 'N/A';

  console.log('\n══════════════════════════════════════════════════════════════════');
  console.log('  ORMS-ATR BACKTEST RESULTS (unbiased, ATR-adaptive, delta-approx)');
  console.log('══════════════════════════════════════════════════════════════════\n');
  console.log(`Days in sample        : ${results.length}`);
  console.log(`ATR range (20d)       : ${minATR} – ${maxATR} pts | median ${medATR} pts`);
  console.log('');
  console.log(`Signal fired          : ${trades.length} days  (${(trades.length/results.length*100).toFixed(0)}% of days)`);
  console.log(`No signal (sat out)   : ${noSignal} days`);
  console.log(`Skipped (OR tight)    : ${skipTight} days`);
  console.log(`Skipped (OR wide)     : ${skipWide} days`);
  console.log('');
  if (trades.length > 0) {
    console.log(`Win rate              : ${winRate}%  (${wins.length}W / ${losses.length}L)`);
    console.log(`Avg winner            : ₹${avgWin}`);
    console.log(`Avg loser             : ₹${avgLoss}`);
    console.log(`Realised R:R          : 1 : ${rr}`);
    console.log('');
    console.log(`Total P&L             : ₹${totalPnL.toLocaleString()}`);
    console.log(`Avg P&L per trade     : ₹${Math.round(totalPnL/trades.length)}`);
    console.log(`Avg P&L per calendar  : ₹${Math.round(totalPnL/results.length)}`);
    console.log(`Max drawdown          : ₹${maxDD.toLocaleString()}`);
    console.log(`Max consec losses     : ${maxConsec}`);
    console.log('');
    console.log('Exit breakdown:');
    Object.entries(exits).forEach(([k, v]) => {
      console.log(`  ${k.padEnd(12)} : ${v.n} trades | ₹${v.pnl.toLocaleString()} total`);
    });
  } else {
    console.log('  No trades generated — adjust ATR baseline or examine OR width distribution');
    // Print OR width distribution for diagnostic
    const ors = results.filter(r => r.OR_W).map(r => parseFloat(r.OR_W)).sort((a,b)=>a-b);
    if (ors.length) {
      console.log(`\n  OR width in ${ors.length} days that passed no_data filter:`);
      console.log(`  Min: ${Math.min(...ors).toFixed(1)} | Median: ${ors[Math.floor(ors.length/2)].toFixed(1)} | Max: ${Math.max(...ors).toFixed(1)} pts`);
    }
  }
  console.log('');
  console.log('NOTE: P&L uses delta approximation (ATM Δ=0.50 + gamma). Excludes theta');
  console.log('      and IV changes. Treat as directional guide — validate with real option prices.');
  console.log('\n══════════════════════════════════════════════════════════════════\n');

  fs.writeFileSync('./backtest-atr-results.json', JSON.stringify(results, null, 2));
  console.log('Full results → backtest-atr-results.json\n');
}

run().catch(console.error);
