#!/usr/bin/env node
/**
 * NIFTY Intraday Monitor — macOS Dialog Approval
 *
 * Watches 5-min NIFTY candles for R1/S1 pivot zone triggers.
 * On trigger → native macOS dialog appears → click Execute to place the order.
 * Also prompts for T1 partial exits, stop losses, and 3:10 PM squareoff.
 *
 * Usage:
 *   node nifty-monitor.cjs             → live mode  (places real Kite orders)
 *   node nifty-monitor.cjs --dry-run   → simulation (dialogs appear, no orders)
 *
 * Start this before 9:15 AM IST on any trading weekday.
 * Requires a valid Kite access token (run node kite-auth.cjs to refresh).
 */

'use strict';

const { KiteConnect } = require('./node_modules/kiteconnect/dist/lib/index.js');
const { spawnSync }   = require('child_process');
const fs              = require('fs');
const path            = require('path');

// ─── Config ───────────────────────────────────────────────────────────────────

const CONFIG_PATH  = path.join(__dirname, 'kite-config.json');
const NIFTY_TOKEN  = 256265;   // NSE:NIFTY 50 instrument token
const DRY_RUN      = process.argv.includes('--dry-run');

const RULES = {
  lots:           2,
  lot_size:       65,   // read from Kite instruments at startup; 65 as fallback
  trigger_pts:    20,   // R1/S1 zone radius — within this many points fires the trigger
  dialog_timeout: 90,   // seconds before the dialog auto-dismisses (= skip)

  // Entry window (IST minutes from midnight)
  no_entry_before: 9 * 60 + 30,    // 9:30 AM — observe-only period before this
  no_entry_after:  13 * 60 + 30,   // 1:30 PM — no new entries after this

  // Risk circuit breakers (from rules.json)
  max_day_loss:   5000,   // ₹5,000 — stop all new entries for the day
  daily_target:   5000,   // ₹5,000 — stop new entries, protect gains

  // Premium erosion stop (Trade 2 CE — second stop condition)
  erosion_pct:    0.50,   // 50% of entry premium lost → alert

  // Exit / admin
  squareoff_warn:  15 * 60 + 10,   // 3:10 PM — warn to close open positions
  market_close:    15 * 60 + 30,   // 3:30 PM — stop the loop
};

// ─── State (reset each session) ───────────────────────────────────────────────

const S = {
  pivots:       null,   // { R2, R1, Pivot, S1, S2 }
  lot_size:     RULES.lot_size,

  openedAboveS1: null,  // bool — set on first candle (gap-down rule check)
  openedAboveR1: null,  // bool — set on first candle (R2 adaptive rule)
  openedAboveR2: null,  // bool — gap-up above R2 = premiums too expensive = no trade

  dayHigh: -Infinity,
  dayLow:   Infinity,

  // Daily P&L circuit breaker
  tradingStopped:     false,    // true when day loss/profit limit hit
  tradingStopReason:  null,     // 'loss_limit' | 'profit_target'

  // Trade 1 — Buy PE at R1
  t1: {
    triggered:   false,
    entered:     false,
    symbol:      null,
    qty:         0,
    entryPrice:  null,   // LTP at time of entry (for erosion check)
    t1Done:      false,  // first 50% exit done
    t2Done:      false,  // second 50% exit done
  },

  // Trade 2 — Buy CE at S1
  t2: {
    triggered:   false,
    entered:     false,
    symbol:      null,
    qty:         0,
    entryPrice:  null,
    t1Done:      false,
    t2Done:      false,
  },

  lastCandleId:    null,   // ISO string — deduplicates candle processing
  squareoffWarned: false,

  // One-shot warning/log flags
  _r2BreakLogged:   false,
  _gapDownLogged:   false,
  _s2BreakLogged:   false,
  _gapUpR2Logged:   false,
  _dayLimitLogged:  false,
  _t1ErosionAlerted: false,
  _t2ErosionAlerted: false,
};

// ─── IST helpers ──────────────────────────────────────────────────────────────

function getIST() {
  // IST = UTC + 5h 30m. No DST in India.
  return new Date(Date.now() + 330 * 60 * 1000);
}

function istMinutes() {
  const t = getIST();
  return t.getUTCHours() * 60 + t.getUTCMinutes();
}

function istHHMM() {
  const t = getIST();
  return `${String(t.getUTCHours()).padStart(2,'0')}:${String(t.getUTCMinutes()).padStart(2,'0')}`;
}

function istHHMMSS() {
  const t = getIST();
  return `${String(t.getUTCHours()).padStart(2,'0')}:${String(t.getUTCMinutes()).padStart(2,'0')}:${String(t.getUTCSeconds()).padStart(2,'0')}`;
}

// ─── Logging ──────────────────────────────────────────────────────────────────

function log(msg) {
  console.log(`[${istHHMMSS()} IST] ${msg}`);
}

// ─── macOS dialogs ────────────────────────────────────────────────────────────

/**
 * Show a native macOS dialog and wait for a button click.
 * Returns the clicked button text, or null if timed out / dismissed.
 * In --dry-run mode always returns the first button (Execute).
 */
function dialog(title, body, buttons = ['Execute', 'Skip'], timeoutSec = RULES.dialog_timeout) {
  if (DRY_RUN) {
    log(`[DRY-RUN] Dialog "${title}" — auto-clicking "${buttons[0]}"`);
    return buttons[0];
  }
  // Escape double-quotes and backslashes for AppleScript string literal
  const esc     = s => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const btnList = buttons.map(b => `"${esc(b)}"`).join(', ');
  const script  = `display dialog "${esc(body)}" with title "${esc(title)}" buttons {${btnList}} default button "${esc(buttons[buttons.length - 1])}" giving up after ${timeoutSec}`;

  const res = spawnSync('osascript', ['-e', script], {
    encoding: 'utf8',
    timeout:  (timeoutSec + 10) * 1000,
  });

  if (res.status !== 0 || !res.stdout) return null;  // timed out or dismissed
  const m = res.stdout.match(/button returned:([^,\n]+)/);
  return m ? m[1].trim() : null;
}

function notify(title, body) {
  const esc    = s => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const script = `display notification "${esc(body)}" with title "${esc(title)}"`;
  spawnSync('osascript', ['-e', script], { encoding: 'utf8' });
}

// ─── Kite init ────────────────────────────────────────────────────────────────

function initKite() {
  const cfg   = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const today = new Date().toISOString().slice(0, 10);
  if (cfg.access_token_date !== today) {
    console.error('\n❌  Kite access token expired.\n    Run: node kite-auth.cjs\n');
    process.exit(1);
  }
  const kc = new KiteConnect({ api_key: cfg.api_key });
  kc.setAccessToken(cfg.access_token);
  return kc;
}

// ─── Pivot computation ────────────────────────────────────────────────────────

function kiteISTDate(d) {
  // Kite stores day-candle dates as midnight IST (= UTC prev-day 18:30), or as the
  // session open time. Either way, adding the IST offset (330 min) gives the
  // correct IST calendar date as "YYYY-MM-DD".
  return new Date(new Date(d).getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
}

async function computePivots(kc) {
  const today = new Date().toISOString().slice(0, 10);
  const from  = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const hist = await kc.getHistoricalData(NIFTY_TOKEN, 'day', from, today);
  if (hist.length < 2) throw new Error('Not enough historical data to compute pivots');

  // Determine whether hist[last] is today's IST session or yesterday's.
  //   - Pre-market: hist[last] = yesterday's completed session → use it directly.
  //   - During/post-market: hist[last] = today's in-progress/completed session
  //                         → use hist[last-1] for yesterday.
  const lastISTDate = kiteISTDate(hist[hist.length - 1].date);
  const todayISTDate = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
  const prevIndex = (lastISTDate === todayISTDate) ? hist.length - 2 : hist.length - 1;

  const prev = hist[prevIndex];
  const H = prev.high, L = prev.low, C = prev.close;
  const P = (H + L + C) / 3;

  return {
    prevOHLC: { date: prev.date, open: prev.open, high: H, low: L, close: C },
    pivots: {
      R2:    +( P + (H - L) ).toFixed(2),
      R1:    +( 2*P - L     ).toFixed(2),
      Pivot: +P.toFixed(2),
      S1:    +( 2*P - H     ).toFixed(2),
      S2:    +( P - (H - L) ).toFixed(2),
    },
  };
}

// ─── Option instrument lookup ─────────────────────────────────────────────────

async function findOption(kc, strike, type) {
  const today = new Date().toISOString().slice(0, 10);
  const insts  = await kc.getInstruments('NFO');
  const opts   = insts.filter(i =>
    i.name === 'NIFTY' &&
    i.instrument_type === type &&
    i.strike === strike
  );
  const upcoming = opts
    .filter(i => new Date(i.expiry).toISOString().slice(0, 10) >= today)
    .sort((a, b) => new Date(a.expiry) - new Date(b.expiry));
  if (!upcoming.length) throw new Error(`No NIFTY ${type} at strike ${strike}`);
  const o = upcoming[0];
  return { symbol: o.tradingsymbol, token: o.instrument_token, lot_size: o.lot_size };
}

async function getLTP(kc, symbol) {
  try {
    const q = await kc.getQuote([`NFO:${symbol}`]);
    return q[`NFO:${symbol}`]?.last_price ?? null;
  } catch { return null; }
}

// ─── Daily P&L circuit breaker ────────────────────────────────────────────────

async function checkDayPnL(kc) {
  if (S.tradingStopped) return;
  try {
    const pos      = await kc.getPositions();
    const nifty    = pos.net.filter(p => p.tradingsymbol.startsWith('NIFTY'));
    const dayPnl   = nifty.reduce((sum, p) => sum + p.pnl, 0);

    if (dayPnl <= -RULES.max_day_loss) {
      S.tradingStopped    = true;
      S.tradingStopReason = 'loss_limit';
      log(`🚨 Day loss limit: ₹${dayPnl.toFixed(0)} ≤ -₹${RULES.max_day_loss} — no new trades today`);
      notify('🚨 Day Loss Limit', `P&L: ₹${dayPnl.toFixed(0)} — trading stopped`);
      dialog(
        '🚨 Day Loss Limit Hit',
        `Today's P&L : ₹${dayPnl.toFixed(0)}\nMax loss cap : -₹${RULES.max_day_loss}\n\nNo new entries for today.\nExisting positions still monitored for exits.`,
        ['OK'],
        15,
      );
    } else if (dayPnl >= RULES.daily_target) {
      S.tradingStopped    = true;
      S.tradingStopReason = 'profit_target';
      log(`🎉 Daily profit target: ₹${dayPnl.toFixed(0)} ≥ ₹${RULES.daily_target} — protecting gains`);
      notify('🎉 Profit Target Hit', `P&L: +₹${dayPnl.toFixed(0)} — trading stopped`);
      dialog(
        '🎉 Daily Target Hit!',
        `Today's P&L : +₹${dayPnl.toFixed(0)}\nDaily target : ₹${RULES.daily_target}\n\nNo new entries — protecting gains.\nExisting positions still monitored for exits.`,
        ['OK'],
        15,
      );
    }
  } catch (e) {
    log(`⚠️  Day P&L check failed: ${e.message}`);
  }
}

// ─── Order placement ──────────────────────────────────────────────────────────

async function placeBuy(kc, symbol, qty) {
  if (DRY_RUN) { log(`[DRY-RUN] BUY ${symbol} × ${qty}`); return 'DRY_RUN'; }
  const o = await kc.placeOrder('regular', {
    exchange: 'NFO', tradingsymbol: symbol,
    transaction_type: 'BUY', quantity: qty,
    product: 'MIS', order_type: 'MARKET', validity: 'DAY',
  });
  return o.order_id;
}

async function placeSell(kc, symbol, qty) {
  if (DRY_RUN) { log(`[DRY-RUN] SELL ${symbol} × ${qty}`); return 'DRY_RUN'; }
  const o = await kc.placeOrder('regular', {
    exchange: 'NFO', tradingsymbol: symbol,
    transaction_type: 'SELL', quantity: qty,
    product: 'MIS', order_type: 'MARKET', validity: 'DAY',
  });
  return o.order_id;
}

// ─── Candle analysis — called once per completed 5-min candle ─────────────────

async function onCandle(kc, candle, allCandles) {
  const { R2, R1, Pivot, S1, S2 } = S.pivots;
  const { open: o, high: h, low: l, close: c } = candle;
  const im = istMinutes();

  // Update session extremes from all candles so far
  for (const can of allCandles) {
    if (can.high > S.dayHigh) S.dayHigh = can.high;
    if (can.low  < S.dayLow ) S.dayLow  = can.low;
  }

  // Set gap flags from the opening (first) candle
  if (S.openedAboveS1 === null && allCandles.length >= 1) {
    const openPrice  = allCandles[0].open;
    S.openedAboveS1  = openPrice > S1;
    S.openedAboveR1  = openPrice > R1;
    S.openedAboveR2  = openPrice > R2;   // big gap-up = premiums too expensive
    log(`Open: ${openPrice} | aboveS1:${S.openedAboveS1}  aboveR1:${S.openedAboveR1}  aboveR2:${S.openedAboveR2}`);
    if (S.openedAboveR2) {
      log(`⚠️  Big gap-up above R2 (open ${openPrice} > R2 ${R2}) — Trade 1 suppressed all day`);
      notify('⚠️ Big Gap-Up Day', `Open ${openPrice} > R2 ${R2} — no PE trades`);
    }
  }

  log(`Candle  O:${o}  H:${h}  L:${l}  C:${c}  |  DayH:${S.dayHigh}  DayL:${S.dayLow}`);

  // ── Daily P&L circuit breaker ─────────────────────────────────────────────
  await checkDayPnL(kc);
  if (S.tradingStopped && !S._dayLimitLogged) {
    S._dayLimitLogged = true;
    log(`⚠️  Trading stopped (${S.tradingStopReason}) — monitoring exits only`);
  }

  // ── TRADE 1 — Buy PE at R1 (or R2 on gap-up days) ────────────────────────
  if (!S.t1.triggered && !S.t1.entered && !S.tradingStopped && im >= RULES.no_entry_before && im <= RULES.no_entry_after) {
    const candleIsRed = c < o;

    if (S.openedAboveR2) {
      // Big gap-up above R2: DO NOT TRADE — premiums too expensive
      if (!S._gapUpR2Logged) {
        S._gapUpR2Logged = true;
        log(`⚠️  Big gap-up: Trade 1 suppressed (opened above R2 ${R2})`);
      }
    } else if (S.openedAboveR1) {
      // Gap-up above R1 (but below R2): use R2 as the rejection zone
      if (Math.abs(h - R2) <= RULES.trigger_pts && candleIsRed) {
        await doTrade1(kc, 'R2', R2);
      }
    } else {
      // Normal day: standard R1 rejection
      const r2Broken = S.dayHigh > R2;
      if (!r2Broken) {
        if (Math.abs(h - R1) <= RULES.trigger_pts && candleIsRed) {
          await doTrade1(kc, 'R1', R1);
        }
      } else if (!S._r2BreakLogged) {
        S._r2BreakLogged = true;
        log(`⚠️  R2 broken (dayHigh ${S.dayHigh} > R2 ${R2}) — Trade 1 suppressed`);
      }
    }
  }

  // ── TRADE 2 — Buy CE at S1 bounce ─────────────────────────────────────────
  if (!S.t2.triggered && !S.t2.entered && !S.tradingStopped && im >= RULES.no_entry_before && im <= RULES.no_entry_after) {
    const candleIsGreen = c > o;
    const s2Broken      = S.dayLow < S2;
    const gapDownOK     = S.openedAboveS1;   // false = opened below S1 = gap-down

    if (!gapDownOK && !S._gapDownLogged) {
      S._gapDownLogged = true;
      log(`⚠️  Gap-down rule: NIFTY opened below S1 (${allCandles[0]?.open ?? '?'} < ${S1}) — Trade 2 suppressed`);
    } else if (s2Broken && !S._s2BreakLogged) {
      S._s2BreakLogged = true;
      log(`⚠️  S2 broken (dayLow ${S.dayLow} < S2 ${S2}) — Trade 2 suppressed`);
    } else if (gapDownOK && !s2Broken) {
      if (Math.abs(l - S1) <= RULES.trigger_pts && candleIsGreen) {
        await doTrade2(kc);
      }
    }
  }

  // ── Exit management ───────────────────────────────────────────────────────
  await checkExits(kc, candle);
}

// ─── Trade 1 execution ────────────────────────────────────────────────────────

async function doTrade1(kc, zone, zoneLevel) {
  S.t1.triggered = true;
  const { R2, Pivot, S1 } = S.pivots;
  const strike = Math.round(zoneLevel / 50) * 50;
  const qty    = RULES.lots * S.lot_size;

  let opt, ltp;
  try {
    opt = await findOption(kc, strike, 'PE');
    ltp = await getLTP(kc, opt.symbol);
  } catch (e) {
    log(`❌ Could not find ${strike} PE: ${e.message}`);
    S.t1.triggered = false;
    return;
  }

  const ltpStr   = ltp != null ? `₹${ltp.toFixed(1)}` : '—';
  const zoneStr  = zone === 'R2' ? `R2 ${zoneLevel} (gap-up adaptive)` : `R1 ${zoneLevel}`;
  const distStr  = Math.abs(S.dayHigh - zoneLevel).toFixed(1);

  const body =
`NIFTY day high : ${S.dayHigh}  (${distStr} pts from ${zone})

Option  : ${opt.symbol}
LTP     : ${ltpStr}
Qty     : ${qty}  (${RULES.lots} lots × ${opt.lot_size})

Target 1 → Pivot ${Pivot}  (exit 50%)
Target 2 → S1    ${S1}     (exit remaining)
Stop     → close above R2 ${R2}`;

  log(`\n🔴  TRADE 1 TRIGGER — ${zone} rejection\n${body}\n`);

  const btn = dialog(`⚡ Trade 1 — ${strike} PE at ${zoneStr}`, body);

  if (btn === 'Execute') {
    try {
      const orderId   = await placeBuy(kc, opt.symbol, qty);
      S.t1.entered    = true;
      S.t1.symbol     = opt.symbol;
      S.t1.qty        = qty;
      S.t1.entryPrice = ltp;   // for 50% erosion stop
      log(`✅ Trade 1 order placed — ${opt.symbol} × ${qty} | Order: ${orderId}`);
      notify('✅ Trade 1 Placed', `${opt.symbol} × ${qty} BUY MIS`);
    } catch (e) {
      log(`❌ Order failed: ${e.message}`);
      notify('❌ Order Failed', e.message);
      S.t1.triggered = false;   // allow retry next candle
    }
  } else {
    log(`⏭️  Trade 1 skipped`);
    // Keep triggered=true so we don't spam the dialog on the next candle.
    // The user consciously chose to skip; respect that.
  }
}

// ─── Trade 2 execution ────────────────────────────────────────────────────────

async function doTrade2(kc) {
  S.t2.triggered = true;
  const { R1, Pivot, S1, S2 } = S.pivots;
  const strike = Math.round(S1 / 50) * 50;
  const qty    = RULES.lots * S.lot_size;

  let opt, ltp;
  try {
    opt = await findOption(kc, strike, 'CE');
    ltp = await getLTP(kc, opt.symbol);
  } catch (e) {
    log(`❌ Could not find ${strike} CE: ${e.message}`);
    S.t2.triggered = false;
    return;
  }

  const ltpStr  = ltp != null ? `₹${ltp.toFixed(1)}` : '—';
  const distStr = Math.abs(S.dayLow - S1).toFixed(1);

  const body =
`NIFTY day low : ${S.dayLow}  (${distStr} pts from S1)

Option  : ${opt.symbol}
LTP     : ${ltpStr}
Qty     : ${qty}  (${RULES.lots} lots × ${opt.lot_size})

Target 1 → Pivot ${Pivot}  (exit 50%)
Target 2 → R1    ${R1}     (exit remaining)
Stop     → close below S2 ${S2}`;

  log(`\n🟢  TRADE 2 TRIGGER — S1 bounce\n${body}\n`);

  const btn = dialog(`⚡ Trade 2 — ${strike} CE at S1 ${S1}`, body);

  if (btn === 'Execute') {
    try {
      const orderId   = await placeBuy(kc, opt.symbol, qty);
      S.t2.entered    = true;
      S.t2.symbol     = opt.symbol;
      S.t2.qty        = qty;
      S.t2.entryPrice = ltp;   // for 50% erosion stop
      log(`✅ Trade 2 order placed — ${opt.symbol} × ${qty} | Order: ${orderId}`);
      notify('✅ Trade 2 Placed', `${opt.symbol} × ${qty} BUY MIS`);
    } catch (e) {
      log(`❌ Order failed: ${e.message}`);
      notify('❌ Order Failed', e.message);
      S.t2.triggered = false;
    }
  } else {
    log(`⏭️  Trade 2 skipped`);
  }
}

// ─── Exit management — runs on every candle ───────────────────────────────────

async function checkExits(kc, candle) {
  const { R2, R1, Pivot, S1, S2 } = S.pivots;
  const { high: h, low: l, close: c } = candle;
  const im = istMinutes();

  // ── T1 partial exit for Trade 1 (PE) ───────────────────────────────────
  if (S.t1.entered && !S.t1.t1Done && l <= Pivot) {
    const exitQty = S.lot_size;   // 1 lot = 50% of 2-lot position
    log(`🎯 Trade 1 Target 1 — NIFTY low ${l} ≤ Pivot ${Pivot}`);
    const btn = dialog(
      '🎯 Trade 1 — Target 1 Reached',
      `NIFTY reached Pivot (${Pivot})\nLow: ${l}\n\nExit ${exitQty} qty (50%) of\n${S.t1.symbol}?`,
      ['Exit 50%', 'Hold'],
    );
    if (btn === 'Exit 50%') {
      try {
        await placeSell(kc, S.t1.symbol, exitQty);
        S.t1.t1Done = true;
        log(`✅ T1 Target-1 exit — ${exitQty} qty of ${S.t1.symbol}`);
        notify('✅ Trade 1 T1', `Sold ${exitQty} qty — Pivot hit`);
      } catch (e) { log(`❌ Partial exit failed: ${e.message}`); }
    }
  }

  // ── T1 partial exit for Trade 2 (CE) ───────────────────────────────────
  if (S.t2.entered && !S.t2.t1Done && h >= Pivot) {
    const exitQty = S.lot_size;
    log(`🎯 Trade 2 Target 1 — NIFTY high ${h} ≥ Pivot ${Pivot}`);
    const btn = dialog(
      '🎯 Trade 2 — Target 1 Reached',
      `NIFTY reached Pivot (${Pivot})\nHigh: ${h}\n\nExit ${exitQty} qty (50%) of\n${S.t2.symbol}?`,
      ['Exit 50%', 'Hold'],
    );
    if (btn === 'Exit 50%') {
      try {
        await placeSell(kc, S.t2.symbol, exitQty);
        S.t2.t1Done = true;
        log(`✅ T2 Target-1 exit — ${exitQty} qty of ${S.t2.symbol}`);
        notify('✅ Trade 2 T1', `Sold ${exitQty} qty — Pivot hit`);
      } catch (e) { log(`❌ Partial exit failed: ${e.message}`); }
    }
  }

  // ── T2 full exit for Trade 1 (PE hits S1) ──────────────────────────────
  if (S.t1.entered && S.t1.t1Done && !S.t1.t2Done && l <= S1) {
    const remainQty = S.lot_size;
    log(`🎯 Trade 1 Target 2 — NIFTY low ${l} ≤ S1 ${S1}`);
    const btn = dialog(
      '🎯 Trade 1 — Target 2 Reached',
      `NIFTY reached S1 (${S1})\nLow: ${l}\n\nExit remaining ${remainQty} qty of\n${S.t1.symbol}?`,
      ['Exit Remaining', 'Hold'],
    );
    if (btn === 'Exit Remaining') {
      try {
        await placeSell(kc, S.t1.symbol, remainQty);
        S.t1.entered = false;
        S.t1.t2Done  = true;
        log(`✅ T1 Target-2 exit — ${remainQty} qty of ${S.t1.symbol}`);
        notify('✅ Trade 1 T2', `Sold ${remainQty} qty — S1 hit`);
      } catch (e) { log(`❌ Target-2 exit failed: ${e.message}`); }
    }
  }

  // ── T2 full exit for Trade 2 (CE hits R1) ──────────────────────────────
  if (S.t2.entered && S.t2.t1Done && !S.t2.t2Done && h >= R1) {
    const remainQty = S.lot_size;
    log(`🎯 Trade 2 Target 2 — NIFTY high ${h} ≥ R1 ${R1}`);
    const btn = dialog(
      '🎯 Trade 2 — Target 2 Reached',
      `NIFTY reached R1 (${R1})\nHigh: ${h}\n\nExit remaining ${remainQty} qty of\n${S.t2.symbol}?`,
      ['Exit Remaining', 'Hold'],
    );
    if (btn === 'Exit Remaining') {
      try {
        await placeSell(kc, S.t2.symbol, remainQty);
        S.t2.entered = false;
        S.t2.t2Done  = true;
        log(`✅ T2 Target-2 exit — ${remainQty} qty of ${S.t2.symbol}`);
        notify('✅ Trade 2 T2', `Sold ${remainQty} qty — R1 hit`);
      } catch (e) { log(`❌ Target-2 exit failed: ${e.message}`); }
    }
  }

  // ── 50% premium erosion — Trade 1 PE ──────────────────────────────────
  if (S.t1.entered && S.t1.entryPrice != null && !S._t1ErosionAlerted) {
    const ltp = await getLTP(kc, S.t1.symbol);
    if (ltp != null && ltp <= S.t1.entryPrice * (1 - RULES.erosion_pct)) {
      S._t1ErosionAlerted  = true;
      const remainQty      = S.t1.t1Done ? S.lot_size : S.t1.qty;
      log(`⚠️  Trade 1 PE erosion: entry ₹${S.t1.entryPrice.toFixed(1)} → now ₹${ltp.toFixed(1)} (-${Math.round(RULES.erosion_pct*100)}%)`);
      const btn = dialog(
        `⚠️ Trade 1 — ${Math.round(RULES.erosion_pct*100)}% Premium Erosion`,
        `Option : ${S.t1.symbol}\nEntry  : ₹${S.t1.entryPrice.toFixed(1)}\nNow    : ₹${ltp.toFixed(1)}\nLoss   : -${Math.round(RULES.erosion_pct*100)}% of premium\n\nExit ${remainQty} qty?`,
        ['Exit Now', 'Hold'],
      );
      if (btn === 'Exit Now') {
        try {
          await placeSell(kc, S.t1.symbol, remainQty);
          S.t1.entered = false;
          log(`⚠️ T1 erosion exit — ${remainQty} qty`);
          notify('⚠️ Trade 1 Erosion Stop', `Exited ${remainQty} qty`);
        } catch (e) { log(`❌ Erosion exit failed: ${e.message}`); }
      }
    }
  }

  // ── 50% premium erosion — Trade 2 CE ──────────────────────────────────
  if (S.t2.entered && S.t2.entryPrice != null && !S._t2ErosionAlerted) {
    const ltp = await getLTP(kc, S.t2.symbol);
    if (ltp != null && ltp <= S.t2.entryPrice * (1 - RULES.erosion_pct)) {
      S._t2ErosionAlerted  = true;
      const remainQty      = S.t2.t1Done ? S.lot_size : S.t2.qty;
      log(`⚠️  Trade 2 CE erosion: entry ₹${S.t2.entryPrice.toFixed(1)} → now ₹${ltp.toFixed(1)} (-${Math.round(RULES.erosion_pct*100)}%)`);
      const btn = dialog(
        `⚠️ Trade 2 — ${Math.round(RULES.erosion_pct*100)}% Premium Erosion`,
        `Option : ${S.t2.symbol}\nEntry  : ₹${S.t2.entryPrice.toFixed(1)}\nNow    : ₹${ltp.toFixed(1)}\nLoss   : -${Math.round(RULES.erosion_pct*100)}% of premium\n\nExit ${remainQty} qty?`,
        ['Exit Now', 'Hold'],
      );
      if (btn === 'Exit Now') {
        try {
          await placeSell(kc, S.t2.symbol, remainQty);
          S.t2.entered = false;
          log(`⚠️ T2 erosion exit — ${remainQty} qty`);
          notify('⚠️ Trade 2 Erosion Stop', `Exited ${remainQty} qty`);
        } catch (e) { log(`❌ Erosion exit failed: ${e.message}`); }
      }
    }
  }

  // ── Stop loss — Trade 1 PE (candle close above R2) ─────────────────────
  if (S.t1.entered && c > R2) {
    const remainQty = S.t1.t1Done ? S.lot_size : S.t1.qty;
    log(`🛑 Trade 1 Stop — NIFTY close ${c} > R2 ${R2}`);
    const btn = dialog(
      '🛑 Trade 1 — Stop Loss',
      `NIFTY closed above R2!\nClose: ${c}  >  R2: ${R2}\n\nExit ${remainQty} qty of\n${S.t1.symbol}?`,
      ['Exit Now', 'Hold'],
    );
    if (btn === 'Exit Now') {
      try {
        await placeSell(kc, S.t1.symbol, remainQty);
        S.t1.entered = false;
        log(`🛑 T1 stop exit — ${remainQty} qty`);
        notify('🛑 Trade 1 Stop', `Exited ${remainQty} qty`);
      } catch (e) { log(`❌ Stop exit failed: ${e.message}`); }
    }
  }

  // ── Stop loss — Trade 2 CE (candle close below S2) ─────────────────────
  if (S.t2.entered && c < S2) {
    const remainQty = S.t2.t1Done ? S.lot_size : S.t2.qty;
    log(`🛑 Trade 2 Stop — NIFTY close ${c} < S2 ${S2}`);
    const btn = dialog(
      '🛑 Trade 2 — Stop Loss',
      `NIFTY closed below S2!\nClose: ${c}  <  S2: ${S2}\n\nExit ${remainQty} qty of\n${S.t2.symbol}?`,
      ['Exit Now', 'Hold'],
    );
    if (btn === 'Exit Now') {
      try {
        await placeSell(kc, S.t2.symbol, remainQty);
        S.t2.entered = false;
        log(`🛑 T2 stop exit — ${remainQty} qty`);
        notify('🛑 Trade 2 Stop', `Exited ${remainQty} qty`);
      } catch (e) { log(`❌ Stop exit failed: ${e.message}`); }
    }
  }

  // ── 3:10 PM squareoff reminder ─────────────────────────────────────────
  if (im >= RULES.squareoff_warn && !S.squareoffWarned) {
    S.squareoffWarned = true;
    let openPos = [];
    try {
      const pos = await kc.getPositions();
      openPos = pos.net.filter(p => p.tradingsymbol.startsWith('NIFTY') && p.quantity !== 0);
    } catch (e) {
      log(`⚠️  Could not fetch positions: ${e.message}`);
    }

    if (openPos.length > 0) {
      const lines  = openPos.map(p => `${p.tradingsymbol}: ₹${p.pnl.toFixed(0)}`).join('\n');
      const btn    = dialog(
        '⚠️  3:10 PM — Close Positions?',
        `${openPos.length} position(s) open:\n${lines}\n\nZerodha MIS auto-squareoff ~3:20 PM.\nClose now for better price?`,
        ['Exit All Now', 'Let Zerodha Handle'],
      );
      if (btn === 'Exit All Now') {
        for (const p of openPos) {
          const exitQty = Math.abs(p.quantity);
          const txn     = p.quantity > 0 ? 'SELL' : 'BUY';
          try {
            if (!DRY_RUN) {
              await kc.placeOrder('regular', {
                exchange: p.exchange, tradingsymbol: p.tradingsymbol,
                transaction_type: txn, quantity: exitQty,
                product: 'MIS', order_type: 'MARKET', validity: 'DAY',
              });
            }
            log(`✅ Exited ${p.tradingsymbol} | P&L: ₹${p.pnl.toFixed(0)}`);
          } catch (e) {
            log(`❌ Exit failed for ${p.tradingsymbol}: ${e.message}`);
          }
        }
      }
    } else {
      log('3:10 PM — no open NIFTY positions.');
    }
  }
}

// ─── Main polling loop ────────────────────────────────────────────────────────

async function main() {
  const POLL_MS      = 30 * 1000;   // check every 30 seconds
  const MARKET_OPEN  = 9 * 60 + 15; // 9:15 AM IST
  const MARKET_CLOSE = 15 * 60 + 30; // 3:30 PM IST

  // ── Banner ─────────────────────────────────────────────────────────────
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  NIFTY Intraday Monitor' + (DRY_RUN ? '  ⚠️  DRY-RUN (no real orders)' : '  🔴 LIVE MODE'));
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  const kc = initKite();
  log('Kite token OK. Fetching pivot levels...');

  // ── Pivots ─────────────────────────────────────────────────────────────
  let pivotData;
  try {
    pivotData = await computePivots(kc);
  } catch (e) {
    console.error(`\n❌  ${e.message}\n`);
    process.exit(1);
  }
  S.pivots = pivotData.pivots;

  // Read actual lot_size from instruments
  try {
    const insts = await kc.getInstruments('NFO');
    const sample = insts.find(i => i.name === 'NIFTY' && i.instrument_type === 'CE');
    if (sample?.lot_size) S.lot_size = sample.lot_size;
  } catch { /* use fallback */ }

  const { R2, R1, Pivot, S1, S2 } = S.pivots;
  const prev = pivotData.prevOHLC;

  console.log(`\n  Prev session OHLC: O:${prev.open}  H:${prev.high}  L:${prev.low}  C:${prev.close}`);
  console.log('\n  ┌──────────────────────────────────────────────────┐');
  console.log(`  │  R2    ${String(R2   ).padEnd(11)}← PE stop (close above)     │`);
  console.log(`  │  R1    ${String(R1   ).padEnd(11)}← TRADE 1 zone  [PE]        │`);
  console.log(`  │  Pivot ${String(Pivot).padEnd(11)}← Target 1 for both trades  │`);
  console.log(`  │  S1    ${String(S1   ).padEnd(11)}← TRADE 2 zone  [CE]        │`);
  console.log(`  │  S2    ${String(S2   ).padEnd(11)}← CE stop (close below)     │`);
  console.log('  └──────────────────────────────────────────────────┘');
  console.log(`\n  Strike for Trade 1 (PE) : ${Math.round(R1 / 50) * 50}`);
  console.log(`  Strike for Trade 2 (CE) : ${Math.round(S1 / 50) * 50}`);
  console.log(`  Lot size : ${S.lot_size}   Qty : ${RULES.lots * S.lot_size} (${RULES.lots} lots)`);
  console.log(`\n  Entry window : 9:30 AM – 1:30 PM IST`);
  console.log(`  Trigger zone : ±${RULES.trigger_pts} pts from R1/S1`);
  console.log(`  Dialog timeout : ${RULES.dialog_timeout}s (no response = Skip)`);
  console.log('\n  Polling every 30s. Press Ctrl+C to stop.\n');

  // ── Tick ───────────────────────────────────────────────────────────────
  async function tick() {
    const im = istMinutes();

    if (im > MARKET_CLOSE) {
      log('Market closed (3:30 PM IST). Shutting down.');
      process.exit(0);
    }

    if (im < MARKET_OPEN) {
      log(`Waiting for market open at 9:15 AM IST  (now ${istHHMM()} IST)…`);
      setTimeout(tick, POLL_MS);
      return;
    }

    // Fetch 5-min candles for today
    const today = new Date().toISOString().slice(0, 10);
    let candles;
    try {
      candles = await kc.getHistoricalData(NIFTY_TOKEN, '5minute', today, today);
    } catch (e) {
      log(`⚠️  Historical fetch error: ${e.message}`);
      setTimeout(tick, POLL_MS);
      return;
    }
    if (!candles || candles.length === 0) {
      setTimeout(tick, POLL_MS);
      return;
    }

    const last     = candles[candles.length - 1];
    const candleId = new Date(last.date).toISOString();

    // Process each completed candle exactly once
    if (candleId !== S.lastCandleId) {
      S.lastCandleId = candleId;
      try {
        await onCandle(kc, last, candles);
      } catch (e) {
        log(`⚠️  Analysis error: ${e.message}`);
      }
    }

    setTimeout(tick, POLL_MS);
  }

  tick();
}

// ─── Graceful shutdown ────────────────────────────────────────────────────────

process.on('SIGINT', () => {
  console.log('\n\n[Monitor stopped by user]\n');
  process.exit(0);
});

main().catch(e => {
  console.error('\n❌  Fatal:', e.message);
  process.exit(1);
});
