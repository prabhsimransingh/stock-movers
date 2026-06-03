// Zero-dependency Node server: serves the UI and proxies Yahoo Finance.
// - Predefined screeners (day_gainers / day_losers) need no key.
// - Business descriptions (assetProfile) need a cookie+crumb handshake.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";

// --- Yahoo cookie + crumb (for quoteSummary) ----------------------------
let crumb = null;
let cookie = null;
let crumbInFlight = null; // single-flight guard so concurrent callers share one refresh

function refreshCrumb() {
  if (crumbInFlight) return crumbInFlight;
  crumbInFlight = (async () => {
    const seed = await fetch("https://fc.yahoo.com", { headers: { "User-Agent": UA } });
    const setCookies = seed.headers.getSetCookie?.() ?? [];
    cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
    const res = await fetch("https://query2.finance.yahoo.com/v1/test/getcrumb", {
      headers: { "User-Agent": UA, Cookie: cookie },
    });
    crumb = (await res.text()).trim();
    if (!crumb || crumb.includes("<")) throw new Error("Failed to obtain Yahoo crumb");
  })().finally(() => { crumbInFlight = null; });
  return crumbInFlight;
}

// --- Business profile cache (sector/industry/summary rarely change) ------
const profileCache = new Map(); // symbol -> { data, ts }
const PROFILE_TTL = 24 * 60 * 60 * 1000;

async function getProfile(symbol) {
  const hit = profileCache.get(symbol);
  if (hit && Date.now() - hit.ts < PROFILE_TTL) return hit.data;

  const fetchOnce = async () => {
    if (!crumb) await refreshCrumb();
    const url =
      `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}` +
      `?modules=assetProfile&crumb=${encodeURIComponent(crumb)}`;
    const res = await fetch(url, { headers: { "User-Agent": UA, Cookie: cookie } });
    return res.json();
  };

  const empty = { sector: null, industry: null, summary: null };
  try {
    let json = await fetchOnce();
    if (json?.finance?.error) {
      // Likely stale crumb — refresh once and retry.
      crumb = null;
      await refreshCrumb();
      json = await fetchOnce();
    }
    const p = json?.quoteSummary?.result?.[0]?.assetProfile;
    if (!p) return empty; // don't cache failures — let the next refresh retry
    const data = {
      sector: p.sector ?? null,
      industry: p.industry ?? null,
      summary: p.longBusinessSummary ?? null,
    };
    profileCache.set(symbol, { data, ts: Date.now() });
    return data;
  } catch {
    return empty;
  }
}

// --- Screeners -----------------------------------------------------------
function mapQuote(q) {
  return {
    symbol: q.symbol,
    name: q.shortName || q.longName || q.symbol,
    price: q.regularMarketPrice,
    change: q.regularMarketChange,
    changePercent: q.regularMarketChangePercent,
    volume: q.regularMarketVolume,
    marketCap: q.marketCap,
    exchange: q.fullExchangeName,
    rating: q.averageAnalystRating ?? null, // e.g. "1.6 - Buy"
    pe: q.forwardPE ?? q.trailingPE ?? null,
    eps: q.epsTrailingTwelveMonths ?? null,
    earningsDate: q.earningsTimestamp ? q.earningsTimestamp * 1000 : null,
    earningsEstimate: !!q.isEarningsDateEstimate,
  };
}

// Predefined screeners (day_gainers / day_losers) — no crumb needed.
async function fetchScreener(scrId, count) {
  const url =
    "https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved" +
    `?scrIds=${scrId}&count=${count}`;
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`Yahoo ${scrId} responded ${res.status}`);
  const data = await res.json();
  return (data?.finance?.result?.[0]?.quotes ?? []).map(mapQuote);
}

// Custom screener (POST) — needed for penny stocks, which the predefined
// gainer/loser screeners exclude. Requires crumb + cookie.
async function fetchCustomScreener(query, sortType, size) {
  const body = JSON.stringify({
    size, offset: 0, sortField: "percentchange", sortType,
    quoteType: "EQUITY", query, userId: "", userIdType: "guid",
  });
  const call = async () => {
    if (!crumb) await refreshCrumb();
    const res = await fetch(
      `https://query1.finance.yahoo.com/v1/finance/screener?crumb=${encodeURIComponent(crumb)}`,
      { method: "POST", headers: { "User-Agent": UA, Cookie: cookie, "Content-Type": "application/json" }, body }
    );
    return res.json();
  };
  let json = await call();
  if (json?.finance?.error) {
    crumb = null;
    await refreshCrumb();
    json = await call();
  }
  return (json?.finance?.result?.[0]?.quotes ?? []).map(mapQuote);
}

const isMajorExchange = (ex) => !!ex && /nasdaq|nyse/i.test(ex);

// price between $0.05 and $5, with real volume, US listings.
const PENNY_QUERY = {
  operator: "AND",
  operands: [
    { operator: "lt", operands: ["intradayprice", 5] },
    { operator: "gt", operands: ["intradayprice", 0.05] },
    { operator: "gt", operands: ["dayvolume", 200000] },
    { operator: "eq", operands: ["region", "us"] },
  ],
};

// Attach business profiles to the rows we'll actually display (batched).
async function enrich(rows) {
  const symbols = [...new Set(rows.map((r) => r.symbol))];
  const profiles = new Map();
  if (!crumb) await refreshCrumb().catch(() => {}); // warm crumb before batching
  const batchSize = 10;
  for (let i = 0; i < symbols.length; i += batchSize) {
    const batch = symbols.slice(i, i + batchSize);
    const results = await Promise.all(batch.map((s) => getProfile(s)));
    batch.forEach((s, j) => profiles.set(s, results[j]));
  }
  return rows.map((r) => ({ ...r, ...profiles.get(r.symbol) }));
}

async function buildMovers() {
  const [gainers, losers, pennyUp, pennyDown] = await Promise.all([
    fetchScreener("day_gainers", 100),
    fetchScreener("day_losers", 100),
    fetchCustomScreener(PENNY_QUERY, "DESC", 15), // penny gainers
    fetchCustomScreener(PENNY_QUERY, "ASC", 15), // penny losers
  ]);

  const bigGainers = gainers
    .filter((r) => isMajorExchange(r.exchange) && r.price >= 5)
    .slice(0, 15);
  const bigLosers = losers
    .filter((r) => isMajorExchange(r.exchange) && r.price >= 5)
    .slice(0, 15);

  // Penny movers: gainers + losers merged, biggest gains first.
  const pennySeen = new Set();
  const penny = [...pennyUp, ...pennyDown]
    .filter((r) => (pennySeen.has(r.symbol) ? false : pennySeen.add(r.symbol)))
    .sort((a, b) => b.changePercent - a.changePercent)
    .slice(0, 20);

  const enriched = await enrich([...bigGainers, ...bigLosers, ...penny]);
  const byKey = new Map(enriched.map((r) => [r.symbol + r.changePercent, r]));
  const remap = (list) => list.map((r) => byKey.get(r.symbol + r.changePercent) ?? r);

  return {
    bigGainers: remap(bigGainers),
    bigLosers: remap(bigLosers),
    penny: remap(penny),
    asOf: Date.now(),
  };
}

const server = http.createServer(async (req, res) => {
  if (req.url.startsWith("/api/movers")) {
    try {
      const payload = await buildMovers();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    } catch (err) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err.message || err) }));
    }
    return;
  }

  const file = req.url === "/" ? "/index.html" : req.url.split("?")[0];
  const filePath = path.join(__dirname, "public", path.normalize(file));
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath);
    const type =
      ext === ".html" ? "text/html" : ext === ".js" ? "text/javascript" : "text/plain";
    res.writeHead(200, { "Content-Type": type });
    res.end(content);
  });
});

server.listen(PORT, () => {
  console.log(`Stock movers running at http://localhost:${PORT}`);
});
