#!/usr/bin/env node
/**
 * Kite Trader — NIFTY Options Order Placement & Monitoring
 * Used by Claude to place, monitor, and exit trades with your confirmation.
 *
 * Usage:
 *   node kite-trader.js quote          → Get live NIFTY spot price
 *   node kite-trader.js chain          → Get NIFTY option chain (ATM ± 5 strikes)
 *   node kite-trader.js positions      → Show open positions + P&L
 *   node kite-trader.js orders         → Show today's orders
 *   node kite-trader.js buy PE 24800   → Place BUY order for NIFTY 24800 PE (2 lots)
 *   node kite-trader.js buy CE 24700   → Place BUY order for NIFTY 24700 CE (2 lots)
 *   node kite-trader.js exit all       → Exit all open NIFTY options positions
 *   node kite-trader.js exit PE        → Exit only PUT positions
 *   node kite-trader.js exit CE        → Exit only CALL positions
 */

const { KiteConnect } = require("./node_modules/kiteconnect/dist/lib/index.js");
const fs = require("fs");
const path = require("path");

const CONFIG_PATH = path.join(__dirname, "kite-config.json");
const STRATEGY = {
  lots: 2,
  qty_per_lot: 65,
  exchange: "NFO",
  underlying: "NIFTY",
};

function loadConfig() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  if (!config.access_token) {
    console.error("❌ No access token. Run: node kite-auth.js first.");
    process.exit(1);
  }
  const today = new Date().toISOString().slice(0, 10);
  if (config.access_token_date !== today) {
    console.error("❌ Access token expired. Run: node kite-auth.js to refresh.");
    process.exit(1);
  }
  return config;
}

function getKite() {
  const config = loadConfig();
  const kc = new KiteConnect({ api_key: config.api_key });
  kc.setAccessToken(config.access_token);
  return kc;
}

async function getNearestExpiry(kc) {
  const instruments = await kc.getInstruments("NFO");
  const niftyOpts = instruments.filter(i => i.name === "NIFTY" && i.instrument_type === "PE" && i.strike === 23800);
  const now = new Date();
  now.setHours(0,0,0,0);
  const future = niftyOpts
    .filter(i => new Date(i.expiry) >= now)
    .sort((a,b) => new Date(a.expiry) - new Date(b.expiry));
  if (future.length === 0) throw new Error("No upcoming NIFTY expiry found");
  const nearest = future[0];
  const symbol = nearest.tradingsymbol;
  const prefix = symbol.replace(/23800PE$/, "");
  return { date: new Date(nearest.expiry), prefix };
}

function buildSymbol(prefix, strike, type) {
  return `${prefix}${strike}${type}`;
}

async function getLiveQuote(kc) {
  try {
    const quote = await kc.getQuote(["NSE:NIFTY 50"]);
    const data = quote["NSE:NIFTY 50"];
    return {
      ltp: data.last_price,
      open: data.ohlc.open,
      high: data.ohlc.high,
      low: data.ohlc.low,
      close: data.ohlc.close,
      change: data.net_change,
    };
  } catch (err) {
    throw new Error("Failed to fetch NIFTY quote: " + err.message);
  }
}

async function getOptionChain(kc) {
  const quote = await getLiveQuote(kc);
  const spot = quote.ltp;
  const atm = Math.round(spot / 50) * 50;
  const strikes = [];
  for (let i = -4; i <= 4; i++) strikes.push(atm + i * 50);

  const expiry = await getNearestExpiry(kc);
  const symbols = [];
  strikes.forEach((s) => {
    symbols.push(`NFO:${expiry.prefix}${s}CE`);
    symbols.push(`NFO:${expiry.prefix}${s}PE`);
  });

  const chain = await kc.getQuote(symbols);
  console.log(`\n📊 NIFTY Option Chain — Spot: ₹${spot.toFixed(2)} | Expiry: ${expiry.prefix}`);
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("Strike  │    CE LTP   │  CE OI   │    PE LTP   │  PE OI");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");

  strikes.forEach((s) => {
    const ce = chain[`NFO:${expiry.prefix}${s}CE`];
    const pe = chain[`NFO:${expiry.prefix}${s}PE`];
    const marker = s === atm ? " ◄ ATM" : "";
    const ceLtp = ce ? ce.last_price.toFixed(1) : "N/A";
    const peLtp = pe ? pe.last_price.toFixed(1) : "N/A";
    const ceOi = ce ? (ce.oi / 1000).toFixed(0) + "K" : "N/A";
    const peOi = pe ? (pe.oi / 1000).toFixed(0) + "K" : "N/A";
    console.log(`${String(s).padEnd(7)} │ ₹${String(ceLtp).padEnd(9)} │ ${String(ceOi).padEnd(8)} │ ₹${String(peLtp).padEnd(9)} │ ${peOi}${marker}`);
  });
  return { spot, atm, chain };
}

async function placeOrder(kc, type, strike) {
  const qty = STRATEGY.lots * STRATEGY.qty_per_lot;
  const expiry = await getNearestExpiry(kc);
  const symbol = buildSymbol(expiry.prefix, strike, type);

  console.log(`\n📋 ORDER DETAILS`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`Symbol   : ${symbol}`);
  console.log(`Action   : BUY`);
  console.log(`Qty      : ${qty} (${STRATEGY.lots} lots × ${STRATEGY.qty_per_lot})`);
  console.log(`Type     : MARKET`);
  console.log(`Product  : MIS (Intraday)`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);

  const order = await kc.placeOrder("regular", {
    exchange: STRATEGY.exchange,
    tradingsymbol: symbol,
    transaction_type: "BUY",
    quantity: qty,
    product: "MIS",
    order_type: "MARKET",
    validity: "DAY",
  });

  console.log(`✅ ORDER PLACED — Order ID: ${order.order_id}`);
  return order;
}

async function exitPositions(kc, filter = "all") {
  const positions = await kc.getPositions();
  const net = positions.net.filter((p) => {
    if (!p.tradingsymbol.startsWith("NIFTY")) return false;
    if (p.quantity === 0) return false;
    if (filter === "PE" && !p.tradingsymbol.includes("PE")) return false;
    if (filter === "CE" && !p.tradingsymbol.includes("CE")) return false;
    return true;
  });

  if (net.length === 0) {
    console.log("ℹ️  No open NIFTY positions to exit.");
    return;
  }

  console.log(`\n🚪 EXITING ${net.length} POSITION(S)...`);
  for (const pos of net) {
    const exitQty = Math.abs(pos.quantity);
    const txn = pos.quantity > 0 ? "SELL" : "BUY";
    const order = await kc.placeOrder("regular", {
      exchange: pos.exchange,
      tradingsymbol: pos.tradingsymbol,
      transaction_type: txn,
      quantity: exitQty,
      product: "MIS",
      order_type: "MARKET",
      validity: "DAY",
    });
    const pnl = pos.pnl >= 0 ? `+₹${pos.pnl.toFixed(0)}` : `-₹${Math.abs(pos.pnl).toFixed(0)}`;
    console.log(`✅ Exited ${pos.tradingsymbol} | P&L: ${pnl} | Order: ${order.order_id}`);
  }
}

async function showPositions(kc) {
  const positions = await kc.getPositions();
  const net = positions.net.filter((p) => p.tradingsymbol.startsWith("NIFTY") && p.quantity !== 0);

  if (net.length === 0) {
    console.log("ℹ️  No open NIFTY positions.");
    return;
  }

  console.log(`\n📈 OPEN POSITIONS`);
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("Symbol                      │ Qty  │ Avg     │ LTP     │ P&L");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  let totalPnl = 0;
  net.forEach((p) => {
    const pnl = p.pnl >= 0 ? `+₹${p.pnl.toFixed(0)}` : `-₹${Math.abs(p.pnl).toFixed(0)}`;
    totalPnl += p.pnl;
    console.log(`${p.tradingsymbol.padEnd(28)} │ ${String(p.quantity).padEnd(4)} │ ₹${String(p.average_price.toFixed(1)).padEnd(6)} │ ₹${String(p.last_price.toFixed(1)).padEnd(6)} │ ${pnl}`);
  });
  const totalStr = totalPnl >= 0 ? `+₹${totalPnl.toFixed(0)}` : `-₹${Math.abs(totalPnl).toFixed(0)}`;
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log(`Total P&L: ${totalStr}`);
}

// Main
(async () => {
  const args = process.argv.slice(2);
  const cmd = args[0];

  try {
    const kc = getKite();

    if (cmd === "quote") {
      const q = await getLiveQuote(kc);
      const changePct = ((q.change / (q.ltp - q.change)) * 100).toFixed(2);
      console.log(`\n📍 NIFTY 50 — ₹${q.ltp.toFixed(2)} (${q.change >= 0 ? "+" : ""}${q.change.toFixed(1)} pts | ${q.change >= 0 ? "+" : ""}${changePct}%)`);
      console.log(`O: ₹${q.open}  H: ₹${q.high}  L: ₹${q.low}  C: ₹${q.close}`);
    } else if (cmd === "chain") {
      await getOptionChain(kc);
    } else if (cmd === "positions") {
      await showPositions(kc);
    } else if (cmd === "orders") {
      const orders = await kc.getOrders();
      const nifty = orders.filter((o) => o.tradingsymbol.startsWith("NIFTY"));
      if (nifty.length === 0) { console.log("ℹ️  No NIFTY orders today."); return; }
      console.log("\n📋 TODAY'S ORDERS");
      nifty.forEach((o) => console.log(`${o.tradingsymbol} | ${o.transaction_type} ${o.quantity} @ ${o.average_price || o.price} | ${o.status}`));
    } else if (cmd === "buy") {
      const type = args[1]?.toUpperCase();
      const strike = parseInt(args[2]);
      if (!["PE", "CE"].includes(type) || isNaN(strike)) {
        console.error("Usage: node kite-trader.js buy [PE|CE] [strike]");
        process.exit(1);
      }
      await placeOrder(kc, type, strike);
    } else if (cmd === "exit") {
      const filter = args[1]?.toUpperCase() || "all";
      await exitPositions(kc, filter);
    } else {
      console.log("NIFTY Kite Trader — Available commands:");
      console.log("  node kite-trader.js quote");
      console.log("  node kite-trader.js chain");
      console.log("  node kite-trader.js positions");
      console.log("  node kite-trader.js orders");
      console.log("  node kite-trader.js buy PE 24800");
      console.log("  node kite-trader.js buy CE 24700");
      console.log("  node kite-trader.js exit all");
      console.log("  node kite-trader.js exit PE");
      console.log("  node kite-trader.js exit CE");
    }
  } catch (err) {
    console.error("❌ Error:", err.message);
    process.exit(1);
  }
})();
