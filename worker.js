const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Pin, Authorization",
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function supaHeaders(env, extra = {}) {
  const key = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY;
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

async function supaGet(env, path) {
  const url = `${env.SUPABASE_URL}/rest/v1/${path}`;
  const res = await fetch(url, { headers: supaHeaders(env) });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Supabase GET ${path} (${res.status}): ${text}`);
  }
  return res.json();
}

async function supaPost(env, path, body, prefer = "return=representation") {
  const url = `${env.SUPABASE_URL}/rest/v1/${path}`;
  const res = await fetch(url, {
    method: "POST",
    headers: supaHeaders(env, { Prefer: prefer }),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Supabase POST ${path} (${res.status}): ${text}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function supaPatch(env, path, body) {
  const url = `${env.SUPABASE_URL}/rest/v1/${path}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: supaHeaders(env, { Prefer: "return=representation" }),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Supabase PATCH ${path} (${res.status}): ${text}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function supaDelete(env, path) {
  const url = `${env.SUPABASE_URL}/rest/v1/${path}`;
  const res = await fetch(url, {
    method: "DELETE",
    headers: supaHeaders(env),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Supabase DELETE ${path} (${res.status}): ${text}`);
  }
}

async function getUsdToEur(env) {
  try {
    if (env.TWELVE_DATA_API_KEY) {
      const r = await fetch(
        `https://api.twelvedata.com/price?symbol=USD/EUR&apikey=${encodeURIComponent(env.TWELVE_DATA_API_KEY)}`
      );
      const d = await r.json();
      const px = toNum(d?.price);
      if (px && px > 0.3 && px < 2.5) return px;
    }
  } catch {}
  try {
    const r = await fetch("https://api.frankfurter.app/latest?from=USD&to=EUR");
    const d = await r.json();
    const px = toNum(d?.rates?.EUR);
    if (px) return px;
  } catch {}
  return 0.93;
}

function toEur(price, currency, usdToEur) {
  const p = toNum(price);
  if (p == null) return null;
  const cur = (currency || "USD").toUpperCase();
  if (cur === "EUR") return p;
  if (cur === "USD") return p * usdToEur;
  if (cur === "HKD") return p * usdToEur * 0.128;
  if (cur === "GBP") return p * usdToEur * 1.27;
  return p * usdToEur;
}

function computeActionStatus(item) {
  const px = toNum(item.price_eur);
  const floor = toNum(item.risk_floor_eur);
  const buy = toNum(item.buy_target_eur);
  const sell = toNum(item.sell_target_eur);
  if (px != null && floor != null && px <= floor) return "RISIKO";
  if (px != null && buy != null && px <= buy) return "KAUFEN";
  if (px != null && sell != null && px >= sell) return "VERKAUFEN";
  return "HALTEN";
}

async function handleDashboard(env) {
  const [assets, snapshots, targets, reports, news, todos, fxRate] = await Promise.all([
    supaGet(env, "assets?select=*&order=name.asc").catch(() => []),
    supaGet(env, "price_snapshots?select=*&order=fetched_at.desc&limit=1000").catch(() => []),
    supaGet(env, "asset_targets?select=*").catch(() => []),
    supaGet(env, "financial_reports?select=*").catch(() => []),
    supaGet(env, "news_events?select=*&order=published_at.desc&limit=300").catch(() => []),
    supaGet(env, "todos?select=*&order=created_at.desc").catch(() => []),
    getUsdToEur(env),
  ]);

  const latestSnap = new Map();
  for (const s of snapshots) {
    if (!latestSnap.has(s.symbol)) latestSnap.set(s.symbol, s);
  }
  const targetMap = new Map(targets.map((t) => [t.symbol, t]));
  const reportMap = new Map(reports.map((r) => [r.symbol, r]));

  const items = assets.map((a) => {
    const snap = latestSnap.get(a.symbol) || {};
    const tgt = targetMap.get(a.symbol) || {};
    const rep = reportMap.get(a.symbol) || {};

    const latestCurrency = snap.currency || a.currency || "USD";
    const latestPrice = toNum(snap.price ?? snap.close ?? a.price);
    const priceEur = toNum(snap.price_eur) ?? toEur(latestPrice, latestCurrency, fxRate);

    const buyTarget = toNum(tgt.buy_target_eur ?? a.buy_target_eur);
    const sellTarget = toNum(tgt.sell_target_eur ?? a.sell_target_eur);
    const entryPrice = toNum(tgt.entry_price_eur ?? a.entry_price_eur);
    const riskFloor = toNum(tgt.risk_floor_eur ?? a.risk_floor_eur);

    const w52Low = toNum(snap.week52_low_eur ?? snap.week52_low);
    const w52High = toNum(snap.week52_high_eur ?? snap.week52_high);
    let w52Pos = toNum(snap.week52_pos_pct);
    if (w52Pos == null && priceEur != null && w52Low != null && w52High != null && w52High > w52Low) {
      w52Pos = Math.round(((priceEur - w52Low) / (w52High - w52Low)) * 100);
    }

    const row = {
      symbol: a.symbol,
      name: a.name || a.symbol,
      wkn: a.wkn || null,
      isin: a.isin || null,
      is_owned: Boolean(tgt.is_owned ?? a.is_owned),
      alert_enabled: Boolean(tgt.alert_enabled ?? a.alert_enabled),
      buy_target_eur: buyTarget,
      sell_target_eur: sellTarget,
      entry_price_eur: entryPrice,
      risk_floor_eur: riskFloor,
      latest_price: latestPrice,
      latest_currency: latestCurrency,
      price_eur: priceEur,
      week52_low_eur: w52Low,
      week52_high_eur: w52High,
      week52_pos_pct: w52Pos,
      position_text: snap.fetched_at ? `Stand ${new Date(snap.fetched_at).toLocaleDateString("de-DE")}` : "Kein Kurs",
      investment_thesis: a.investment_thesis || rep.risk_details || "",
      report: rep,
    };
    row.action_status = computeActionStatus(row);
    return row;
  });

  const counts = {
    buy: items.filter((i) => i.action_status === "KAUFEN").length,
    sell: items.filter((i) => i.action_status === "VERKAUFEN").length,
    risk: items.filter((i) => i.action_status === "RISIKO").length,
  };

  return jsonResponse({
    ok: true,
    items,
    news,
    todos,
    fx: { usd_to_eur: fxRate },
    counts,
  });
}

async function fetchQuoteProvider(env, symbol) {
  let price = null;
  let currency = "USD";

  if (env.FINNHUB_API_KEY) {
    try {
      const r = await fetch(
        `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(env.FINNHUB_API_KEY)}`
      );
      const d = await r.json();
      if (toNum(d?.c) && Number(d.c) > 0) {
        price = Number(d.c);
        currency = symbol.endsWith(".DE") || symbol.endsWith(".F") ? "EUR" : symbol.endsWith(".HK") ? "HKD" : "USD";
      }
    } catch {}
  }

  if (price == null && env.TWELVE_DATA_API_KEY) {
    try {
      const r = await fetch(
        `https://api.twelvedata.com/price?symbol=${encodeURIComponent(symbol)}&apikey=${encodeURIComponent(env.TWELVE_DATA_API_KEY)}`
      );
      const d = await r.json();
      if (toNum(d?.price) && Number(d.price) > 0) {
        price = Number(d.price);
        currency = symbol.endsWith(".DE") || symbol.endsWith(".F") ? "EUR" : symbol.endsWith(".HK") ? "HKD" : "USD";
      }
    } catch {}
  }

  return price != null ? { symbol, price, currency } : null;
}

async function handleSyncQuotes(env, url) {
  const batch = Number(url.searchParams.get("batch") || "0");
  const limit = Number(url.searchParams.get("limit") || "10");
  const fxRate = await getUsdToEur(env);
  const assets = await supaGet(env, "assets?select=symbol,currency&order=symbol.asc");
  const slice = assets.slice(batch * limit, (batch + 1) * limit);

  let updated = 0;
  for (const a of slice) {
    const q = await fetchQuoteProvider(env, a.symbol);
    if (!q) continue;
    const priceEur = toEur(q.price, q.currency, fxRate);
    await supaPost(env, "price_snapshots", {
      symbol: a.symbol,
      price: q.price,
      currency: q.currency,
      price_eur: priceEur,
      fetched_at: new Date().toISOString(),
    }).catch(() => {});
    updated++;
  }
  return jsonResponse({ ok: true, batch, count: slice.length, updated });
}

async function handleSyncNews(env) {
  if (!env.FINNHUB_API_KEY) return jsonResponse({ ok: true, inserted: 0, note: "No FINNHUB_API_KEY" });
  const assets = await supaGet(env, "assets?select=symbol&limit=15");
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  let inserted = 0;

  for (const a of assets) {
    if (a.symbol.includes(".")) continue;
    try {
      const r = await fetch(
        `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(a.symbol)}&from=${from}&to=${to}&token=${encodeURIComponent(env.FINNHUB_API_KEY)}`
      );
      const list = await r.json();
      if (!Array.isArray(list)) continue;
      for (const n of list.slice(0, 3)) {
        if (!n.headline || !n.url) continue;
        await supaPost(
          env,
          "news_events",
          {
            symbol: a.symbol,
            headline: n.headline,
            url: n.url,
            source: n.source || "Finnhub",
            sentiment: "NEUTRAL",
            published_at: n.datetime ? new Date(n.datetime * 1000).toISOString() : new Date().toISOString(),
          },
          "resolution=ignore-duplicates,return=minimal"
        ).catch(() => {});
        inserted++;
      }
    } catch {}
  }
  return jsonResponse({ ok: true, inserted });
}

async function handleDualQuote(env, url) {
  const symbol = (url.searchParams.get("symbol") || "").trim();
  if (!symbol) return jsonResponse({ ok: false, error: "Missing symbol" }, 400);
  const fxRate = await getUsdToEur(env);
  const base = symbol.split(".")[0];
  const [us, eu] = await Promise.all([
    fetchQuoteProvider(env, base),
    fetchQuoteProvider(env, symbol.endsWith(".DE") ? symbol : `${base}.DE`),
  ]);
  return jsonResponse({
    ok: true,
    symbol,
    usQuote: us ? { ...us, price_eur: toEur(us.price, us.currency, fxRate) } : null,
    euQuote: eu ? { ...eu, price_eur: toEur(eu.price, eu.currency, fxRate) } : null,
  });
}

async function handleHistory(env, url) {
  const symbol = (url.searchParams.get("symbol") || "").trim();
  if (!symbol) return jsonResponse({ ok: false, error: "Missing symbol" }, 400);

  if (env.TWELVE_DATA_API_KEY) {
    try {
      const r = await fetch(
        `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=1day&outputsize=60&apikey=${encodeURIComponent(env.TWELVE_DATA_API_KEY)}`
      );
      const d = await r.json();
      if (Array.isArray(d?.values) && d.values.length) {
        const series = d.values
          .slice()
          .reverse()
          .map((v) => ({ date: v.datetime, close: Number(v.close) }))
          .filter((p) => Number.isFinite(p.close));
        return jsonResponse({ ok: true, symbol, currency: d.meta?.currency || "USD", series });
      }
    } catch {}
  }

  const snaps = await supaGet(
    env,
    `price_snapshots?symbol=eq.${encodeURIComponent(symbol)}&order=fetched_at.asc&limit=60`
  ).catch(() => []);
  return jsonResponse({
    ok: true,
    symbol,
    currency: "EUR",
    series: snaps.map((s) => ({
      date: (s.fetched_at || "").slice(0, 10),
      close: Number(s.price_eur ?? s.price ?? 0),
    })),
  });
}

async function handleToggleOwned(env, request) {
  const body = await request.json();
  const symbol = body.symbol;
  if (!symbol) return jsonResponse({ ok: false, error: "Missing symbol" }, 400);
  const existing = await supaGet(env, `asset_targets?symbol=eq.${encodeURIComponent(symbol)}`).catch(() => []);
  const patch = {};
  for (const k of ["is_owned", "alert_enabled", "entry_price_eur", "risk_floor_eur"]) {
    if (body[k] !== undefined) patch[k] = body[k];
  }
  if (existing.length) {
    await supaPatch(env, `asset_targets?symbol=eq.${encodeURIComponent(symbol)}`, patch);
  } else {
    await supaPost(env, "asset_targets", { symbol, ...patch });
  }
  return jsonResponse({ ok: true });
}

async function handleTargets(env, request) {
  const body = await request.json();
  const symbol = body.symbol;
  if (!symbol) return jsonResponse({ ok: false, error: "Missing symbol" }, 400);
  const existing = await supaGet(env, `asset_targets?symbol=eq.${encodeURIComponent(symbol)}`).catch(() => []);
  const patch = {
    buy_target_eur: body.buy_target_eur === "" ? null : toNum(body.buy_target_eur),
    sell_target_eur: body.sell_target_eur === "" ? null : toNum(body.sell_target_eur),
  };
  if (existing.length) {
    await supaPatch(env, `asset_targets?symbol=eq.${encodeURIComponent(symbol)}`, patch);
  } else {
    await supaPost(env, "asset_targets", { symbol, ...patch });
  }
  return jsonResponse({ ok: true });
}

async function handleTodos(env, request) {
  if (request.method === "DELETE") {
    const id = new URL(request.url).searchParams.get("id");
    if (!id) return jsonResponse({ ok: false, error: "Missing id" }, 400);
    await supaDelete(env, `todos?id=eq.${encodeURIComponent(id)}`);
    return jsonResponse({ ok: true });
  }
  const body = await request.json();
  if (body.id) {
    await supaPatch(env, `todos?id=eq.${encodeURIComponent(body.id)}`, { is_done: Boolean(body.is_done) });
    return jsonResponse({ ok: true });
  }
  await supaPost(env, "todos", {
    symbol: body.symbol || null,
    title: body.title,
    category: body.category || "PRUEFEN",
    is_done: false,
  });
  return jsonResponse({ ok: true });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);
    const p = url.pathname;

    try {
      if (request.method === "GET" && p === "/push-config") {
        return jsonResponse({
          ok: true,
          vapidPublicKey: env.VAPID_PUBLIC_KEY || null,
          webPushEnabled: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY),
          ntfyFallbackEnabled: false,
        });
      }
      if (request.method === "GET" && p === "/dashboard") return await handleDashboard(env);
      if (request.method === "GET" && p === "/dual-quote") return await handleDualQuote(env, url);
      if (request.method === "GET" && p === "/history") return await handleHistory(env, url);
      if (request.method === "GET" && p === "/disruptors") {
        const items = await supaGet(env, "disruptors?select=*&order=early_indicator_score.desc").catch(() => []);
        return jsonResponse({ ok: true, items });
      }
      if (request.method === "POST" && (p === "/push-subscribe" || p === "/push/subscribe")) {
        const body = await request.json().catch(() => ({}));
        await supaPost(env, "push_subscriptions", {
          endpoint: body.subscription?.endpoint || body.endpoint || "",
          payload: body,
        }, "resolution=merge-duplicates,return=minimal").catch(() => {});
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && (p === "/push-test" || p === "/push/test")) {
        return jsonResponse({ ok: true, sentWebPush: 0, failed: 0, note: "Push-Route aktiv" });
      }
      if (request.method === "POST" && p === "/sync-quotes") return await handleSyncQuotes(env, url);
      if (request.method === "POST" && p === "/sync-news") return await handleSyncNews(env);
      if (request.method === "POST" && p === "/toggle-owned") return await handleToggleOwned(env, request);
      if (request.method === "POST" && p === "/targets") return await handleTargets(env, request);
      if ((request.method === "POST" || request.method === "DELETE") && p === "/todos") {
        return await handleTodos(env, request);
      }
      return jsonResponse({ ok: false, error: "Not found" }, 404);
    } catch (err) {
      return jsonResponse({ ok: false, error: err?.message || "Internal worker error" }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(handleSyncQuotes(env, new URL("https://local/sync-quotes?batch=0&limit=15")).catch(() => {}));
  },
};
