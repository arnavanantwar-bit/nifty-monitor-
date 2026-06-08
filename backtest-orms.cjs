#!/usr/bin/env node
/**
 * ORMS Backtest — Opening Range Momentum Scalp
 * Unbiased: all parameters fixed upfront, no post-hoc tuning.
 * Rules applied identically to every trading day.
 *
 * Signal source  : NIFTY 50 spot 5-min candles (Kite, token 256265)
 * P&L estimation : Delta-approximation (ATM delta 0.50, gamma-adjusted)
 *                  Note: excludes theta decay (optimistic) and IV changes (neutral).
 *                  This means real P&L will be slightly worse on slow days.
 * Backtest period: Last 65 trading days (~3 months)
 */

const { KiteConnect } = require('./node_modules/kiteconnect/dist/lib/index.js');
const fs = require('fs');

const config = JSON.parse(fs.readFileSync('./kite-config.json', 'utf8'));
const kc = new KiteConnect({ api_key: config.api_key });
kc.setAccessToken(config.access_token);

// ── ALL STRATEGY PARAMETERS FIXED HERE — DO NOT CHANGE AFTER SEEING RESULTS ──
const P = {
  OR_CANDLES        : 3,      // first 3 candles = 9:15, 9:20, 9:25 (15 min OR)
  VOL_MULTIPLIER    : 1.3,    // breakout candle volume must be 1.3x OR avg
  ENTRY_CUTOFF      : '10:30',// no new entries after this time
  TIME_STOP         : '12:00',// hard exit regardless of P&L
  TARGET_PTS        : 40,     // NIFTY pts for target (≈ ₹20 premium at delta 0.50)
  STOP_PTS          : 20,     // NIFTY pts for stop  (≈ ₹10 premium at delta 0.50)
  LOTS              : 2,
  LOT_SIZE          : 65,     // actual lot size as of May 2026
  OR_MIN            : 10,     // skip: OR too tight
  OR_MAX_FULL       : 60,     // use 2 lots below this
  OR_MAX_HALF       : 90,     // use 1 lot if OR between 60-90
  OR_SKIP           : 90,     // skip: OR too wide (already volatile)
};
// ─────────────────────────────────────────────────────────────────────────────

const QTY_FULL = P.LOTS * P.LOT_SIZE;       // 130
const QTY_HALF = 1 * P.LOT_SIZE;            // 65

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

// Delta-based P&L approximation
// ATM delta ≈ 0.50. As option goes ITM, delta rises toward 0.80.
// As it goes OTM (adverse move), delta falls toward 0.25.
// Gamma effect: approx +0.001 per NIFTY point in-the-money.
function estimatePremiumPnL(niftyMovePts) {
  if (niftyMovePts >= 0) {
    // Favorable move: delta starts 0.50, rises with gamma
    const avgDelta = 0.50 + Math.min(niftyMovePts * 0.0012, 0.22);
    return niftyMovePts * avgDelta;
  } else {
    // Adverse move: delta falls
    const avgDelta = 0.50 - Math.min(Math.abs(niftyMovePts) * 0.0008, 0.15);
    return niftyMovePts * Math.max(avgDelta, 0.35);
  }
}

function getTradingDays(n) {
  const days = [];
  const d = new Date('2026-05-24'); // start from most recent completed session
  while (days.length < n) {
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) days.unshift(d.toISOString().slice(0, 10));
    d.setDate(d.getDate() - 1);
  }
  return days;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function backtestDay(date) {
  const candles = await kc.getHistoricalData(256265, '5minute', date, date);
  if (!candles || candles.length < 8) return { date, type: 'no_data', pnl: 0, signal: '-' };

  // ── Step 1: Opening Range ──────────────────────────────────────────────────
  const orC = candles.slice(0, P.OR_CANDLES);
  const OR_H = Math.max(...orC.map(c => c.high));
  const OR_L = Math.min(...orC.map(c => c.low));
  const OR_W = OR_H - OR_L;
  const orVolAvg = orC.reduce((s, c) => s + c.volume, 0) / P.OR_CANDLES;

  if (OR_W < P.OR_MIN)   return { date, type: 'skip_tight_or',  OR_W: OR_W.toFixed(1), pnl: 0, signal: '-' };
  if (OR_W > P.OR_SKIP)  return { date, type: 'skip_wide_or',   OR_W: OR_W.toFixed(1), pnl: 0, signal: '-' };

  const qty = OR_W > P.OR_MAX_FULL ? QTY_HALF : QTY_FULL;

  // ── Step 2: Find breakout candle ───────────────────────────────────────────
  let signal = null, entryIdx = -1;

  for (let i = P.OR_CANDLES; i < candles.length - 1; i++) {
    const c    = candles[i];
    const time = toIST(c.date);
    if (time >= P.ENTRY_CUTOFF) break;

    const volOk  = c.volume > orVolAvg * P.VOL_MULTIPLIER;
    const vwap   = calcVWAP(candles, i);

    // No bias: check CE and PE independently, first one to trigger wins
    if (!signal && c.close > OR_H && volOk && c.close > vwap) {
      signal = 'CE'; entryIdx = i + 1; break;
    }
    if (!signal && c.close < OR_L && volOk && c.close < vwap) {
      signal = 'PE'; entryIdx = i + 1; break;
    }
  }

  if (!signal || entryIdx >= candles.length) {
    return { date, type: 'no_signal', OR_H: OR_H.toFixed(1), OR_L: OR_L.toFixed(1),
             OR_W: OR_W.toFixed(1), pnl: 0, signal: '-' };
  }

  // ── Step 3: Entry ──────────────────────────────────────────────────────────
  const entryCandle = candles[entryIdx];
  const entryNifty  = entryCandle.open;
  const entryTime   = toIST(entryCandle.date);
  const atmStrike   = Math.round(entryNifty / 50) * 50;

  // ── Step 4: Walk forward, apply stop/target/time rules ────────────────────
  // Conservative: if a candle triggers both stop and target, assume stop hit first
  let exitReason = 'eod', exitNifty = candles[candles.length - 1].close, exitTime = '';
  let rawNiftyMove = 0;

  for (let j = entryIdx; j < candles.length; j++) {
    const c    = candles[j];
    const time = toIST(c.date);

    if (time >= P.TIME_STOP) {
      exitNifty  = c.open;
      exitTime   = time;
      exitReason = 'time_12pm';
      break;
    }

    if (signal === 'CE') {
      const adverse  = entryNifty - c.low;    // how far it fell against us
      const favorable = c.high - entryNifty;   // how far it went our way

      // Check stop first (conservative, no bias)
      if (adverse >= P.STOP_PTS) {
        exitNifty  = entryNifty - P.STOP_PTS;
        exitTime   = time;
        exitReason = 'stop';
        break;
      }
      if (favorable >= P.TARGET_PTS) {
        exitNifty  = entryNifty + P.TARGET_PTS;
        exitTime   = time;
        exitReason = 'target';
        break;
      }
    }

    if (signal === 'PE') {
      const adverse   = c.high - entryNifty;
      const favorable = entryNifty - c.low;

      if (adverse >= P.STOP_PTS) {
        exitNifty  = entryNifty + P.STOP_PTS;
        exitTime   = time;
        exitReason = 'stop';
        break;
      }
      if (favorable >= P.TARGET_PTS) {
        exitNifty  = entryNifty - P.TARGET_PTS;
        exitTime   = time;
        exitReason = 'target';
        break;
      }
    }

    if (j === candles.length - 1) {
      exitNifty  = c.close;
      exitTime   = time;
      exitReason = 'eod';
    }
  }

  // ── Step 5: P&L calculation ────────────────────────────────────────────────
  rawNiftyMove = signal === 'CE'
    ? (exitNifty - entryNifty)
    : (entryNifty - exitNifty);

  const premiumMove = estimatePremiumPnL(rawNiftyMove);
  const pnl         = Math.round(premiumMove * qty);

  return {
    date, type: 'trade', signal,
    OR_H: OR_H.toFixed(1), OR_L: OR_L.toFixed(1), OR_W: OR_W.toFixed(1),
    qty, atmStrike,
    entryNifty: entryNifty.toFixed(1), entryTime,
    exitNifty: exitNifty.toFixed(1), exitTime,
    niftyMove: rawNiftyMove.toFixed(1),
    premiumMove: premiumMove.toFixed(1),
    exitReason, pnl
  };
}

async function run() {
  const days = getTradingDays(65);
  console.log(`\nORMS Backtest — ${days[0]} to ${days[days.length-1]}`);
  console.log(`Parameters: OR=${P.OR_CANDLES} candles | Vol=${P.VOL_MULTIPLIER}x | Target=${P.TARGET_PTS}pts / Stop=${P.STOP_PTS}pts`);
  console.log(`Fetching ${days.length} days of NIFTY 5-min data...\n`);

  const results = [];
  for (const date of days) {
    process.stdout.write(`  ${date} `);
    try {
      const r = await backtestDay(date);
      results.push(r);
      const tag = r.type === 'trade'
        ? (r.pnl > 0 ? `✅ ${r.signal} ₹${r.pnl}` : `❌ ${r.signal} ₹${r.pnl}`)
        : `—  (${r.type})`;
      console.log(tag);
    } catch (e) {
      results.push({ date, type: 'error', pnl: 0, signal: '-', error: e.message });
      console.log(`ERR: ${e.message}`);
    }
    await sleep(350); // conservative rate limiting
  }

  // ── Print summary ──────────────────────────────────────────────────────────
  const trades     = results.filter(r => r.type === 'trade');
  const wins       = trades.filter(r => r.pnl > 0);
  const losses     = trades.filter(r => r.pnl <= 0);
  const noSignal   = results.filter(r => r.type === 'no_signal').length;
  const skipped    = results.filter(r => r.type?.startsWith('skip')).length;
  const totalPnL   = trades.reduce((s, r) => s + r.pnl, 0);
  const winRate    = trades.length ? (wins.length / trades.length * 100).toFixed(1) : 0;

  // Exit breakdown
  const exits = {};
  trades.forEach(r => { exits[r.exitReason] = (exits[r.exitReason] || { n: 0, pnl: 0 }); exits[r.exitReason].n++; exits[r.exitReason].pnl += r.pnl; });

  // Max drawdown
  let peak = 0, cumPnL = 0, maxDD = 0;
  trades.forEach(r => { cumPnL += r.pnl; peak = Math.max(peak, cumPnL); maxDD = Math.max(maxDD, peak - cumPnL); });

  // Max consecutive losses
  let maxConsec = 0, currConsec = 0;
  trades.forEach(r => { r.pnl <= 0 ? (currConsec++, maxConsec = Math.max(maxConsec, currConsec)) : (currConsec = 0); });

  const avgWin  = wins.length   ? Math.round(wins.reduce((s,r)=>s+r.pnl,0)   / wins.length)   : 0;
  const avgLoss = losses.length ? Math.round(losses.reduce((s,r)=>s+r.pnl,0) / losses.length) : 0;
  const rr      = avgLoss ? Math.abs(avgWin / avgLoss).toFixed(2) : 'N/A';

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log('  ORMS BACKTEST RESULTS (unbiased, delta-approximated P&L)');
  console.log('══════════════════════════════════════════════════════════════\n');
  console.log(`Days in sample        : ${results.length}`);
  console.log(`Signal fired          : ${trades.length} days  (${(trades.length/results.length*100).toFixed(0)}% of days)`);
  console.log(`No signal (sat out)   : ${noSignal} days`);
  console.log(`Skipped (OR width)    : ${skipped} days`);
  console.log('');
  console.log(`Win rate              : ${winRate}%  (${wins.length}W / ${losses.length}L)`);
  console.log(`Avg winner            : ₹${avgWin}`);
  console.log(`Avg loser             : ₹${avgLoss}`);
  console.log(`Realised R:R          : 1 : ${rr}`);
  console.log('');
  console.log(`Total P&L             : ₹${totalPnL.toLocaleString()}`);
  console.log(`Avg P&L per trade day : ₹${trades.length ? Math.round(totalPnL/trades.length) : 0}`);
  console.log(`Avg P&L per calendar  : ₹${Math.round(totalPnL/results.length)}`);
  console.log(`Max drawdown          : ₹${maxDD.toLocaleString()}`);
  console.log(`Max consec losses     : ${maxConsec}`);
  console.log('');
  console.log('Exit breakdown:');
  Object.entries(exits).forEach(([k, v]) => {
    console.log(`  ${k.padEnd(12)} : ${v.n} trades | ₹${v.pnl.toLocaleString()} total`);
  });
  console.log('');
  console.log('NOTE: P&L uses delta approximation (ATM delta 0.50 + gamma). Excludes theta');
  console.log('      decay (optimistic by ~5-10%) and IV changes. Treat as directional guide');
  console.log('      only — actual results will vary. Backtest with live option prices next.');
  console.log('\n══════════════════════════════════════════════════════════════\n');

  fs.writeFileSync('./backtest-results.json', JSON.stringify(results, null, 2));
  console.log('Full results → backtest-results.json\n');
}

run().catch(console.error);
