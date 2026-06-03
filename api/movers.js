// Vercel serverless function — same logic as server.js but exported as a handler.
// Module-level vars persist across warm invocations within the same instance,
// so the crumb + profile cache still work; they just reset on cold starts.

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";

// ── Crumb / cookie (for quoteSummary assetProfile) ─────────────────
let crumb = null;
let cookie = null;
let crumbInFlight = null;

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

// ── Profile cache (sector / industry / summary) ─────────────────────
const profileCache = new Map();
const PROFILE_TTL = 24 * 60 * 60 * 1000;

async function getProfile(symbol) {
  const hit = profileCache.get(symbol);
  if (hit && Date.now() - hit.ts < PROFILE_TTL) return hit.data;

  const empty = { sector: null, industry: null, summary: null };
  const fetchOnce = async () => {
    if (!crumb) await refreshCrumb();
    const url =
      `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}` +
      `?modules=assetProfile&crumb=${encodeURIComponent(crumb)}`;
    const res = await fetch(url, { headers: { "User-Agent": UA, Cookie: cookie } });
    return res.json();
  };

  try {
    let json = await fetchOnce();
    if (json?.finance?.error) {
      crumb = null;
      await refreshCrumb();
      json = await fetchOnce();
    }
    const p = json?.quoteSummary?.result?.[0]?.assetProfile;
    if (!p) return empty;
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

// ── Quote mapper ────────────────────────────────────────────────────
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
    rating: q.averageAnalystRating ?? null,
    pe: q.forwardPE ?? q.trailingPE ?? null,
    eps: q.epsTrailingTwelveMonths ?? null,
    earningsDate: q.earningsTimestamp ? q.earningsTimestamp * 1000 : null,
    earningsEstimate: !!q.isEarningsDateEstimate,
  };
}

// ── Predefined screeners (no crumb needed) ──────────────────────────
async function fetchScreener(scrId, count) {
  const url =
    "https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved" +
    `?scrIds=${scrId}&count=${count}`;
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`Yahoo ${scrId} responded ${res.status}`);
  const data = await res.json();
  return (data?.finance?.result?.[0]?.quotes ?? []).map(mapQuote);
}

// ── Custom screener (penny stocks, needs crumb) ─────────────────────
const PENNY_QUERY = {
  operator: "AND",
  operands: [
    { operator: "lt", operands: ["intradayprice", 5] },
    { operator: "gt", operands: ["intradayprice", 0.05] },
    { operator: "gt", operands: ["dayvolume", 200000] },
    { operator: "eq", operands: ["region", "us"] },
  ],
};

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

// ── Enrich rows with business profiles ─────────────────────────────
async function enrich(rows) {
  const symbols = [...new Set(rows.map((r) => r.symbol))];
  const profiles = new Map();
  if (!crumb) await refreshCrumb().catch(() => {});
  const batchSize = 10;
  for (let i = 0; i < symbols.length; i += batchSize) {
    const batch = symbols.slice(i, i + batchSize);
    const results = await Promise.all(batch.map((s) => getProfile(s)));
    batch.forEach((s, j) => profiles.set(s, results[j]));
  }
  return rows.map((r) => ({ ...r, ...profiles.get(r.symbol) }));
}

// ── Build full movers payload ───────────────────────────────────────
async function buildMovers() {
  const [gainers, losers, pennyUp, pennyDown] = await Promise.all([
    fetchScreener("day_gainers", 100),
    fetchScreener("day_losers", 100),
    fetchCustomScreener(PENNY_QUERY, "DESC", 15),
    fetchCustomScreener(PENNY_QUERY, "ASC", 15),
  ]);

  const bigGainers = gainers.filter((r) => isMajorExchange(r.exchange) && r.price >= 5).slice(0, 15);
  const bigLosers  = losers.filter((r) => isMajorExchange(r.exchange) && r.price >= 5).slice(0, 15);

  const pennySeen = new Set();
  const penny = [...pennyUp, ...pennyDown]
    .filter((r) => (pennySeen.has(r.symbol) ? false : pennySeen.add(r.symbol)))
    .sort((a, b) => b.changePercent - a.changePercent)
    .slice(0, 20);

  const enriched = await enrich([...bigGainers, ...bigLosers, ...penny]);
  const byKey = new Map(enriched.map((r) => [r.symbol + r.changePercent, r]));
  const remap = (list) => list.map((r) => byKey.get(r.symbol + r.changePercent) ?? r);

  return { bigGainers: remap(bigGainers), bigLosers: remap(bigLosers), penny: remap(penny), asOf: Date.now() };
}

// ── Vercel handler ──────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  try {
    const payload = await buildMovers();
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(payload);
  } catch (err) {
    res.status(502).json({ error: String(err.message || err) });
  }
};
