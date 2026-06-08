#!/usr/bin/env node
/**
 * Kite Connect Authentication
 * Run this once each morning before market opens to get a fresh access token.
 * Usage: node kite-auth.js
 */

const { KiteConnect } = require("kiteconnect");
const http = require("http");
const fs = require("fs");
const path = require("path");

const CONFIG_PATH = path.join(__dirname, "kite-config.json");

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  fs.chmodSync(CONFIG_PATH, 0o600);
}

async function authenticate() {
  const config = loadConfig();
  const kc = new KiteConnect({ api_key: config.api_key });

  // Check if today's token is still valid
  const today = new Date().toISOString().slice(0, 10);
  if (config.access_token && config.access_token_date === today) {
    console.log("✅ Access token already valid for today.");
    console.log("Token:", config.access_token.slice(0, 10) + "...");
    return config.access_token;
  }

  // Generate login URL
  const loginUrl = kc.getLoginURL();
  console.log("\n🔐 KITE LOGIN REQUIRED");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("1. Open this URL in your browser:");
  console.log("\n   " + loginUrl + "\n");
  console.log("2. Log in with your Zerodha credentials");
  console.log("3. You'll be redirected — waiting for token...");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n");

  // Start local server to capture the request_token
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const requestToken = url.searchParams.get("request_token");

      if (!requestToken) {
        res.end("No token found. Please try again.");
        return;
      }

      res.end("<h2>✅ Login successful! You can close this tab.</h2>");
      server.close();

      try {
        console.log("🔄 Exchanging request token for access token...");
        const session = await kc.generateSession(requestToken, config.api_secret);
        const accessToken = session.access_token;

        // Save to config
        config.access_token = accessToken;
        config.access_token_date = today;
        saveConfig(config);

        console.log("✅ Access token saved successfully!");
        console.log("📅 Valid for:", today);
        resolve(accessToken);
      } catch (err) {
        console.error("❌ Failed to generate session:", err.message);
        reject(err);
      }
    });

    server.listen(80, "127.0.0.1", () => {
      console.log("⏳ Waiting for Zerodha redirect on http://127.0.0.1 ...");
    });

    server.on("error", (err) => {
      if (err.code === "EACCES") {
        console.error("❌ Port 80 requires sudo. Run: sudo node kite-auth.js");
      } else {
        console.error("❌ Server error:", err.message);
      }
      reject(err);
    });

    // Timeout after 3 minutes
    setTimeout(() => {
      server.close();
      reject(new Error("Login timed out after 3 minutes"));
    }, 180000);
  });
}

authenticate().catch(console.error);
