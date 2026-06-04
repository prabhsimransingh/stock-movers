// Vercel serverless — handles all sub-types via ?type= query param:
//   /api/movers            → full movers (gainers, losers, penny)
//   /api/movers?type=sectors  → 11 sector ETF performance
//   /api/movers?type=news&symbol=X  → news headlines for a symbol
//   /api/movers?type=chart&symbol=X → intraday 5m sparkline
//   /api/movers?type=quotes&symbols=X,Y → batch quote for watchlist

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";

// ── Crumb / cookie ──────────────────────────────────────────────────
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

// ── Profile cache ───────────────────────────────────────────────────
const profileCache = new Map();
const PROFILE_TTL = 24 * 60 * 60 * 1000;

async function getProfile(symbol) {
  const hit = profileCache.get(symbol);
  if (hit && Date.now() - hit.ts < PROFILE_TTL) return hit.data;
  const empty = { sector: null, industry: null, summary: null };
  const fetchOnce = async () => {
    if (!crumb) await refreshCrumb();
    const res = await fetch(
      `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=assetProfile&crumb=${encodeURIComponent(crumb)}`,
      { headers: { "User-Agent": UA, Cookie: cookie } }
    );
    return res.json();
  };
  try {
    let json = await fetchOnce();
    if (json?.finance?.error) { crumb = null; await refreshCrumb(); json = await fetchOnce(); }
    const p = json?.quoteSummary?.result?.[0]?.assetProfile;
    if (!p) return empty;
    const data = { sector: p.sector ?? null, industry: p.industry ?? null, summary: p.longBusinessSummary ?? null };
    profileCache.set(symbol, { data, ts: Date.now() });
    return data;
  } catch { return empty; }
}

// ── Quote mapper (includes all new fields) ──────────────────────────
function mapQuote(q) {
  return {
    symbol: q.symbol,
    name: q.shortName || q.longName || q.symbol,
    price: q.regularMarketPrice,
    change: q.regularMarketChange,
    changePercent: q.regularMarketChangePercent,
    open: q.regularMarketOpen ?? null,
    dayHigh: q.regularMarketDayHigh ?? null,
    dayLow: q.regularMarketDayLow ?? null,
    volume: q.regularMarketVolume,
    avgVolume: q.averageDailyVolume3Month ?? q.averageDailyVolume10Day ?? null,
    marketCap: q.marketCap,
    exchange: q.fullExchangeName,
    marketState: q.marketState ?? null,
    rating: q.averageAnalystRating ?? null,
    pe: q.forwardPE ?? q.trailingPE ?? null,
    eps: q.epsTrailingTwelveMonths ?? null,
    earningsDate: q.earningsTimestamp ? q.earningsTimestamp * 1000 : null,
    earningsEstimate: !!q.isEarningsDateEstimate,
    fiftyTwoWeekHigh: q.fiftyTwoWeekHigh ?? null,
    fiftyTwoWeekLow: q.fiftyTwoWeekLow ?? null,
    fiftyTwoWeekChangePercent: q.fiftyTwoWeekChangePercent ?? null,
    preMarketPrice: q.preMarketPrice ?? null,
    preMarketChange: q.preMarketChange ?? null,
    preMarketChangePercent: q.preMarketChangePercent ?? null,
    postMarketPrice: q.postMarketPrice ?? null,
    postMarketChange: q.postMarketChange ?? null,
    postMarketChangePercent: q.postMarketChangePercent ?? null,
  };
}

// ── Screeners ───────────────────────────────────────────────────────
async function fetchScreener(scrId, count) {
  const res = await fetch(
    `https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?scrIds=${scrId}&count=${count}`,
    { headers: { "User-Agent": UA } }
  );
  if (!res.ok) throw new Error(`Yahoo ${scrId} responded ${res.status}`);
  return ((await res.json())?.finance?.result?.[0]?.quotes ?? []).map(mapQuote);
}

const PENNY_QUERY = {
  operator: "AND", operands: [
    { operator: "lt", operands: ["intradayprice", 5] },
    { operator: "gt", operands: ["intradayprice", 0.05] },
    { operator: "gt", operands: ["dayvolume", 200000] },
    { operator: "eq", operands: ["region", "us"] },
  ],
};

async function fetchCustomScreener(query, sortType, size) {
  const body = JSON.stringify({ size, offset: 0, sortField: "percentchange", sortType, quoteType: "EQUITY", query, userId: "", userIdType: "guid" });
  const call = async () => {
    if (!crumb) await refreshCrumb();
    const res = await fetch(
      `https://query1.finance.yahoo.com/v1/finance/screener?crumb=${encodeURIComponent(crumb)}`,
      { method: "POST", headers: { "User-Agent": UA, Cookie: cookie, "Content-Type": "application/json" }, body }
    );
    return res.json();
  };
  let json = await call();
  if (json?.finance?.error) { crumb = null; await refreshCrumb(); json = await call(); }
  return (json?.finance?.result?.[0]?.quotes ?? []).map(mapQuote);
}

const isMajor = (ex) => !!ex && /nasdaq|nyse/i.test(ex);

async function enrich(rows) {
  const symbols = [...new Set(rows.map((r) => r.symbol))];
  if (!crumb) await refreshCrumb().catch(() => {});
  const profiles = new Map();
  for (let i = 0; i < symbols.length; i += 10) {
    const batch = symbols.slice(i, i + 10);
    const results = await Promise.all(batch.map((s) => getProfile(s)));
    batch.forEach((s, j) => profiles.set(s, results[j]));
  }
  return rows.map((r) => ({ ...r, ...profiles.get(r.symbol) }));
}

// ── Build movers ────────────────────────────────────────────────────
async function buildMovers() {
  const [gainers, losers, pennyUp, pennyDown] = await Promise.all([
    fetchScreener("day_gainers", 100),
    fetchScreener("day_losers", 100),
    fetchCustomScreener(PENNY_QUERY, "DESC", 15),
    fetchCustomScreener(PENNY_QUERY, "ASC", 15),
  ]);
  const bigGainers = gainers.filter((r) => isMajor(r.exchange) && r.price >= 5).slice(0, 15);
  const bigLosers  = losers.filter((r) => isMajor(r.exchange) && r.price >= 5).slice(0, 15);
  const pennySeen = new Set();
  const penny = [...pennyUp, ...pennyDown]
    .filter((r) => (pennySeen.has(r.symbol) ? false : pennySeen.add(r.symbol)))
    .sort((a, b) => b.changePercent - a.changePercent)
    .slice(0, 20);
  const enriched = await enrich([...bigGainers, ...bigLosers, ...penny]);
  const byKey = new Map(enriched.map((r) => [r.symbol + r.changePercent, r]));
  const remap = (list) => list.map((r) => byKey.get(r.symbol + r.changePercent) ?? r);
  // Determine market state from first available quote
  const marketState = gainers[0]?.marketState ?? losers[0]?.marketState ?? null;
  return { bigGainers: remap(bigGainers), bigLosers: remap(bigLosers), penny: remap(penny), marketState, asOf: Date.now() };
}

// ── Sectors ─────────────────────────────────────────────────────────
const SECTOR_ETFS = [
  { name: "Technology",    short: "Tech",    symbol: "XLK" },
  { name: "Financials",    short: "Finance", symbol: "XLF" },
  { name: "Energy",        short: "Energy",  symbol: "XLE" },
  { name: "Health Care",   short: "Health",  symbol: "XLV" },
  { name: "Industrials",   short: "Indust.", symbol: "XLI" },
  { name: "Materials",     short: "Matls",   symbol: "XLB" },
  { name: "Cons. Discr.",  short: "Cons. D", symbol: "XLY" },
  { name: "Cons. Staples", short: "Cons. S", symbol: "XLP" },
  { name: "Real Estate",   short: "RE",      symbol: "XLRE" },
  { name: "Utilities",     short: "Util.",   symbol: "XLU" },
  { name: "Comm. Svcs",    short: "Comm",    symbol: "XLC" },
  { name: "S&P 500",       short: "SPY",     symbol: "SPY" },
];

async function buildSectors() {
  const symbols = SECTOR_ETFS.map((s) => s.symbol).join(",");
  // Try v7 quote (may need crumb)
  const fetchQuotes = async () => {
    if (!crumb) await refreshCrumb();
    const res = await fetch(
      `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${symbols}&crumb=${encodeURIComponent(crumb)}`,
      { headers: { "User-Agent": UA, Cookie: cookie } }
    );
    return res.json();
  };
  let json = await fetchQuotes();
  if (json?.finance?.error || !json?.quoteResponse?.result) {
    crumb = null; await refreshCrumb(); json = await fetchQuotes();
  }
  const quotes = json?.quoteResponse?.result ?? [];
  const quoteMap = new Map(quotes.map((q) => [q.symbol, q]));
  return SECTOR_ETFS.map((etf) => {
    const q = quoteMap.get(etf.symbol);
    return {
      ...etf,
      price: q?.regularMarketPrice ?? null,
      changePercent: q?.regularMarketChangePercent ?? null,
      change: q?.regularMarketChange ?? null,
    };
  });
}

// ── News ────────────────────────────────────────────────────────────
async function buildNews(symbol) {
  // Yahoo search endpoint — usually works without crumb
  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(symbol)}&newsCount=5&quotesCount=0&enableFuzzyQuery=false&enableCb=true&enableNavLinks=false`,
      { headers: { "User-Agent": UA } }
    );
    const json = await res.json();
    const articles = (json?.news ?? []).slice(0, 5).map((a) => ({
      title: a.title,
      url: a.link,
      publisher: a.publisher,
      publishedAt: a.providerPublishTime ? a.providerPublishTime * 1000 : null,
    }));
    return { symbol, articles };
  } catch (e) {
    return { symbol, articles: [] };
  }
}

// ── Sparkline chart ─────────────────────────────────────────────────
async function buildChart(symbol) {
  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=1d&includePrePost=false`,
      { headers: { "User-Agent": UA } }
    );
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    if (!result) return { symbol, points: [] };
    const timestamps = result.timestamp ?? [];
    const quote = result.indicators?.quote?.[0] ?? {};
    const points = timestamps.map((t, i) => ({
      t: t * 1000,
      c: quote.close?.[i] ?? null,
      o: quote.open?.[i] ?? null,
    })).filter((p) => p.c != null);
    return { symbol, points };
  } catch (e) {
    return { symbol, points: [] };
  }
}

// ── Batch quotes (watchlist) ─────────────────────────────────────────
async function buildQuotes(symbolList) {
  const symbols = symbolList.filter(Boolean).join(",");
  if (!symbols) return [];
  const fetchQ = async () => {
    if (!crumb) await refreshCrumb();
    const res = await fetch(
      `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbols)}&crumb=${encodeURIComponent(crumb)}`,
      { headers: { "User-Agent": UA, Cookie: cookie } }
    );
    return res.json();
  };
  let json = await fetchQ();
  if (json?.finance?.error) { crumb = null; await refreshCrumb(); json = await fetchQ(); }
  return (json?.quoteResponse?.result ?? []).map(mapQuote);
}

// ── Vercel handler ──────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const url = new URL(req.url, "https://placeholder.vercel.app");
  const type = url.searchParams.get("type");
  const symbol = url.searchParams.get("symbol");
  const symbols = url.searchParams.get("symbols");

  try {
    if (type === "sectors") {
      return res.status(200).json(await buildSectors());
    }
    if (type === "news" && symbol) {
      return res.status(200).json(await buildNews(symbol));
    }
    if (type === "chart" && symbol) {
      return res.status(200).json(await buildChart(symbol));
    }
    if (type === "quotes" && symbols) {
      return res.status(200).json(await buildQuotes(symbols.split(",")));
    }
    // Default: full movers
    return res.status(200).json(await buildMovers());
  } catch (err) {
    return res.status(502).json({ error: String(err.message || err) });
  }
};
