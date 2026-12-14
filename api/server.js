// Imports
const express = require("express");
const app = express();
app.set("query parser", "simple");
const path = require("path");
const port = process.env.PORT || 3000;
// Files are sent relative to this root, so a dot folder higher up the path
// (such as a .claude worktree) does not trip the dotfile check and 404.
const PUBLIC_DIR = path.join(__dirname, "../public");
app.use(express.static(PUBLIC_DIR, {
  setHeaders(res, filePath) {
    // Long-cache assets, but never the HTML pages themselves
    if (!filePath.endsWith(".html")) {
      res.setHeader("Cache-Control", "public, max-age=86400");
    }
  }
}));

// Drip REST API (v2)
const DRIP_URL = (process.env.DRIP_API_URL || "https://api.getdrip.com") + "/v2/" + process.env.DRIPACCOUNT + "/";
const DRIP_AUTH = "Basic " + Buffer.from(process.env.DRIPTOKEN).toString("base64");

async function drip(resource, payload) {
  const response = await fetch(DRIP_URL + resource, {
    method: "POST",
    headers: { Authorization: DRIP_AUTH, "Content-Type": "application/json" },
    body: JSON.stringify({ [resource]: [payload] }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new Error("Drip " + resource + " responded " + response.status + ": " + await response.text());
  }
  return response;
}

// Meraki AP MAC address -> park location (verified against the Meraki
// dashboard AP list, 2026-09-08)
const AP_LOCATIONS = {
  "e0:cb:bc:4a:fb:68": "Apgar",
  "ac:17:c8:10:ee:c3": "Many Glacier",
  "ac:17:c8:10:ef:0b": "Belton / Depot",
  "ac:17:c8:10:ef:0c": "St Mary",
  "e4:55:a8:e6:63:90": "Two Medicine",
  "e0:cb:bc:bf:bd:a9": "Test AP"
};

// Locations exempt from the 30-minute session limit and post-session cooldown
const UNLIMITED_LOCATIONS = new Set(["St Mary"]);

// Session cooldown: after a guest's 30-minute session ends, their device
// (client_mac) must wait before it can sign in again. State lives in
// Upstash Redis (Vercel Marketplace) via its REST API; every failure path
// fails OPEN so a storage problem never blocks park WiFi.
const SESSION_SECONDS = 1800;
const COOLDOWN_SECONDS = parseInt(process.env.WIFI_COOLDOWN_SECONDS || "1800", 10);
const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
const fs = require("fs");
const cooldownTemplate = fs.readFileSync(path.join(__dirname, "cooldown.html"), "utf8");

async function kv(command) {
  if (!KV_URL || !KV_TOKEN) return null; // not configured -> cooldown disabled
  try {
    const response = await fetch(KV_URL, {
      method: "POST",
      headers: { Authorization: "Bearer " + KV_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) throw new Error("KV responded " + response.status);
    return (await response.json()).result;
  } catch (error) {
    console.error("KV error (failing open):", error.message);
    return null;
  }
}

// Returns null if the grant may proceed, or minutes remaining if cooling down.
// Records the grant timestamp on a device's first grant of a session.
async function checkCooldown(client_mac) {
  if (!client_mac) return null;
  const key = "grant:" + client_mac.toLowerCase();
  const grantedAt = await kv(["GET", key]);
  const now = Math.floor(Date.now() / 1000);
  if (grantedAt) {
    const age = now - parseInt(grantedAt, 10);
    if (age >= SESSION_SECONDS) {
      return Math.max(1, Math.ceil((SESSION_SECONDS + COOLDOWN_SECONDS - age) / 60));
    }
    return null; // mid-session re-splash (e.g. roaming between APs): allow, keep original clock
  }
  await kv(["SET", key, String(now), "EX", String(SESSION_SECONDS + COOLDOWN_SECONDS)]);
  return null;
}

// Express Middleware - form body parsing
app.use(express.urlencoded({ extended: false }));

// GET '/' Endpoint
app.get(["/", "/apgar", "/depot", "/stmary"], (req, res) => {
  res.sendFile("index.html", { root: PUBLIC_DIR });
});

// GET error page
app.get("/{*splat}", (req, res) => {
  res.status(404).sendFile("404.html", { root: PUBLIC_DIR });
});

// POST Endpoint
app.post(["/", "/submit", "/depot", "/stmary"], async (req, res) => {
  const getHost = url => {
    return url.replace(/^((\w+:)?\/\/[^/]+\/?).*$/, "$1");
  };

  // Parse URL to Get Queries
  const referer = req.get("referer");
  if (!referer) {
    return res.status(404).sendFile("404.html", { root: PUBLIC_DIR });
  }
  const query = referer.replace(getHost(referer), "");
  const parsedQuery = Object.fromEntries(new URLSearchParams(query));
  const base_grant_url = parsedQuery.base_grant_url;
  const node_mac = parsedQuery.node_mac;
  const client_mac = parsedQuery.client_mac;
  const location = AP_LOCATIONS[(node_mac || "").toLowerCase()];
  console.log('Email:', req.body.email);
  console.log('Node Mac:', node_mac, '->', location || 'Unknown');

  if (!base_grant_url) {
    return res.status(404).sendFile("404.html", { root: PUBLIC_DIR });
  }

  const unlimited = UNLIMITED_LOCATIONS.has(location);

  // Enforce the post-session cooldown for this device
  const cooldownMinutes = unlimited ? null : await checkCooldown(client_mac);
  if (cooldownMinutes !== null) {
    console.log("Cooldown active for", client_mac, "-", cooldownMinutes, "min left");
    return res.status(429).send(cooldownTemplate.replace(/{{minutes}}/g, String(cooldownMinutes)));
  }

  // After Meraki grants access, send the guest to the Conservancy's connected page.
  // Unlimited locations omit duration, so the Meraki dashboard's splash frequency applies.
  const loginUrl = base_grant_url
    + "?continue_url=" + encodeURIComponent("https://glacier.org/connected/")
    + (unlimited ? "" : "&duration=" + SESSION_SECONDS);

  // Get Drip Payload (drip() wraps these into {subscribers: [...]} / {events: [...]})
  const subscriberPayload = {
    email: req.body.email,
    tags: ["Gated Login"],
  };
  if (location) {
    subscriberPayload.custom_fields = { wifi_location: location };
  }

  const eventPayload = {
    email: req.body.email,
    action: 'Wifi Login',
    properties: {
      location: location || "Unknown",
      node_mac: node_mac || "unknown",
    },
  };

  // Send Drip Info and Redirect. The two Drip calls run in parallel, and a
  // Drip failure must not block the guest's WiFi access - always redirect.
  const recordTasks = [
    drip("subscribers", subscriberPayload),
    drip("events", eventPayload)
  ];
  if (!location && node_mac) {
    // Unmapped AP: remember its MAC so it can be identified and added to AP_LOCATIONS
    recordTasks.push(kv(["SADD", "wifi:unknown_macs", node_mac.toLowerCase()]));
  }
  Promise.all(recordTasks)
    .then(([subscriberResponse, eventResponse]) => {
      console.log("Drip createUpdateSubscriber response code:", subscriberResponse.status);
      console.log("Drip recordEvents response code:", eventResponse.status);
    })
    .catch(error => {
      console.error("Error in Drip operations:", error.message);
    })
    .then(() => {
      res.redirect(303, loginUrl);
    });
});

// Start Server
app.listen(port, () => {
  console.log("Listening on " + port);
});