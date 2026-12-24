import { buildPushPayload } from "@block65/webcrypto-web-push";

const ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const DEFAULT_PROFILE = "matthias";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Pin, X-Profile-Id",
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
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function sanitizeProfileId(raw) {
  const cleaned = String(raw || DEFAULT_PROFILE)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 40);
  return cleaned || DEFAULT_PROFILE;
}

function getProfileId(request, url, body = null) {
  return sanitizeProfileId(
    body?.profile_id ||
      request.headers.get("X-Profile-Id") ||
      url.searchParams.get("profile") ||
      DEFAULT_PROFILE
  );
}

function getSupabaseConfig(env) {
  const url = String(env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const key = String(env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!url || !key) {
    throw new Error("SUPABASE_URL oder SUPABASE_SECRET_KEY fehlt in Cloudflare.");
  }
  return {
    url,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
  };
}

function hasVapidConfig(env) {
  return Boolean(
    String(env.VAPID_PUBLIC_KEY || "").trim() &&
      String(env.VAPID_PRIVATE_KEY || "").trim() &&
      String(env.VAPID_SUBJECT || "").trim()
  );
}

// PIN-Prüfung komplett deaktiviert
function checkPin() {
  return true;
}

async function safeJson(res, fallback) {
  if (!res || !res.ok) return fallback;
  try {
    return await res.json();
  } catch {
    return fallback;
  }
}

function evaluatePositionStatus({ priceEur, buyTargetEur, sellTargetEur, entryPriceEur, riskFloorEur }) {
  if (priceEur === null || !Number.isFinite(priceEur) || priceEur <= 0) {
    return { status: "OFFEN", positionText: "Kein aktueller Kurs" };
  }
  if (entryPriceEur !== null && entryPriceEur > 0) {
    if (riskFloorEur !== null && riskFloorEur > 0 && priceEur <= riskFloorEur) {
      return { status: "RISIKO", positionText: `Unter Risiko-Schwelle (${riskFloorEur.toFixed(2)} €)` };
    }
    if ((priceEur - entryPriceEur) / entryPriceEur <= -0.15) {
      return { status: "RISIKO", positionText: "Rückschlag >= 15 % unter Einstand" };
    }
  }
  if (buyTargetEur !== null && buyTargetEur > 0 && priceEur <= buyTargetEur) {
    return { status: "KAUFEN", positionText: `<= Kaufziel (${buyTargetEur.toFixed(2)} €)` };
  }
  if (sellTargetEur !== null && sellTargetEur > 0 && priceEur >= sellTargetEur) {
    return { status: "VERKAUFEN", positionText: `>= Verkaufsziel (${sellTargetEur.toFixed(2)} €)` };
  }
  return { status: "HALTEN", positionText: "Innerhalb der Haltespanne" };
}

async function fetchUsdEurFx() {
  try {
    const res = await fetch("https://api.frankfurter.dev/v2/rate/usd/eur");
    if (res.ok) {
      const rate = toNum((await res.json())?.rate);
      if (rate !== null && rate > 0.5 && rate < 1.5) return { rate, source: "frankfurter" };
    }
  } catch {}
  try {
    const res = await fetch("https://api.frankfurter.app/latest?from=USD&to=EUR");
    if (res.ok) {
      const rate = toNum((await res.json())?.rates?.EUR);
      if (rate !== null && rate > 0.5 && rate < 1.5) return { rate, source: "frankfurter" };
    }
  } catch {}
  return { rate: 0.93, source: "fallback" };
}

function currencyFactor(currency, usdToEur) {
  const c = String(currency || "USD").toUpperCase();
  if (c === "EUR") return 1;
  if (c === "DKK") return usdToEur * 0.134;
  if (c === "HKD") return usdToEur / 7.78;
  if (c === "GBP") return usdToEur * 1.27;
  if (c === "CHF") return usdToEur * 1.13;
  return usdToEur;
}

async function fetchYahooQuote(yahooSymbol, fallbackCurrency) {
  if (!yahooSymbol) return null;
  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=1d&range=5d`,
      { headers: { "User-Agent": "Mozilla/5.0" } }
    );
    if (!res.ok) return null;
    const meta = (await res.json())?.chart?.result?.[0]?.meta;
    const price = toNum(meta?.regularMarketPrice) ?? toNum(meta?.chartPreviousClose);
    if (price === null || price <= 0) return null;
    return {
      price,
      currency: meta?.currency || fallbackCurrency || (yahooSymbol.endsWith(".DE") ? "EUR" : "USD"),
      source: "yahoo",
    };
  } catch {
    return null;
  }
}

async function resolveIdentifierToAsset(rawQuery, env) {
  const clean = String(rawQuery || "").trim().toUpperCase();
  if (!clean) return null;

  if (env.OPENFIGI_API_KEY && /^[A-Z0-9]{6,12}$/.test(clean)) {
    try {
      const idType = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(clean) ? "ID_ISIN" : "WKN";
      const res = await fetch("https://api.openfigi.com/v3/mapping", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-OPENFIGI-APIKEY": env.OPENFIGI_API_KEY,
        },
        body: JSON.stringify([{ idType, idValue: clean }]),
      });
      const data = await safeJson(res, []);
      const first = data?.[0]?.data?.[0];
      if (first?.ticker) {
        const sym =
          first.exchCode === "GY" || first.exchCode === "GR"
            ? `${first.ticker}.DE`
            : first.exchCode === "DC"
            ? `${first.ticker}.CO`
            : first.ticker;
        return {
          symbol: sym,
          name: first.name || sym,
          currency: sym.endsWith(".DE") ? "EUR" : sym.endsWith(".CO") ? "DKK" : "USD",
          wkn: idType === "WKN" ? clean : null,
          isin: idType === "ID_ISIN" ? clean : null,
        };
      }
    } catch {}
  }

  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(clean)}&quotesCount=6&newsCount=0`,
      { headers: { "User-Agent": "Mozilla/5.0" } }
    );
    const data = await safeJson(res, {});
    const hit = (data?.quotes || []).find(
      (item) => item.symbol && ["EQUITY", "ETF", "CRYPTOCURRENCY", "INDEX"].includes(item.quoteType)
    );
    if (hit) {
      const sym = String(hit.symbol).toUpperCase();
      return {
        symbol: sym,
        name: hit.longname || hit.shortname || sym,
        currency: sym.endsWith(".DE") ? "EUR" : sym.endsWith(".CO") ? "DKK" : "USD",
        wkn: /^[A-Z0-9]{6}$/.test(clean) ? clean : null,
        isin: /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(clean) ? clean : null,
      };
    }
  } catch {}

  return null;
}

async function fetchAssetQuote(asset, env) {
  const provSym = asset.provider_symbol || asset.symbol;
  const isCrypto = asset.quote_provider === "finnhub_crypto";
  const isEuropean =
    String(provSym).includes(".DE") ||
    String(provSym).includes(".F") ||
    String(provSym).includes(".HK") ||
    String(provSym).includes(".CO");

  if (!isEuropean && env.FINNHUB_API_KEY && (asset.quote_provider === "finnhub" || isCrypto)) {
    try {
      const res = await fetch(
        `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(provSym)}&token=${encodeURIComponent(env.FINNHUB_API_KEY)}`
      );
      const c = toNum((await res.json())?.c);
      if (res.ok && c !== null && c > 0) {
        return { price: c, currency: asset.currency || "USD", source: "finnhub" };
      }
    } catch {}
  }

  const yahooSym = isCrypto ? `${asset.symbol}-USD` : provSym;
  const yq = await fetchYahooQuote(yahooSym, asset.currency);
  if (yq) return yq;

  if (yahooSym !== asset.symbol) {
    const yq2 = await fetchYahooQuote(asset.symbol, asset.currency);
    if (yq2) return yq2;
  }

  if (env.TWELVE_DATA_API_KEY) {
    try {
      const tdSym = asset.twelve_symbol || asset.symbol;
      const res = await fetch(
        `https://api.twelvedata.com/price?symbol=${encodeURIComponent(tdSym)}&apikey=${encodeURIComponent(env.TWELVE_DATA_API_KEY)}`
      );
      const px = toNum((await res.json())?.price);
      if (res.ok && px !== null && px > 0) {
        return {
          price: px,
          currency: String(asset.symbol).endsWith(".DE") ? "EUR" : asset.currency || "USD",
          source: "twelvedata",
        };
      }
    } catch {}
  }

  return null;
}

async function upsertAssetFlexible(sb, payload) {
  const symbol = String(payload.symbol || "").trim().toUpperCase();
  const baseRow = {
    symbol,
    name: String(payload.name || symbol).trim().slice(0, 120),
    category: String(payload.category || "ALLGEMEIN").trim().toUpperCase(),
    wkn: payload.wkn ? String(payload.wkn).trim().toUpperCase() : null,
    isin: payload.isin ? String(payload.isin).trim().toUpperCase() : null,
    currency: String(payload.currency || (symbol.endsWith(".DE") ? "EUR" : symbol.endsWith(".CO") ? "DKK" : "USD")).toUpperCase(),
    quote_provider: "yahoo",
    provider_symbol: symbol,
    is_active: true,
  };

  let res = await fetch(`${sb.url}/rest/v1/assets?on_conflict=symbol`, {
    method: "POST",
    headers: { ...sb.headers, Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify([baseRow]),
  });

  if (!res.ok) {
    const errText = await res.text();
    if (errText.includes("assets_category_check")) {
      const fallbackRow = { ...baseRow, category: "ALLGEMEIN" };
      res = await fetch(`${sb.url}/rest/v1/assets?on_conflict=symbol`, {
        method: "POST",
        headers: { ...sb.headers, Prefer: "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify([fallbackRow]),
      });
      if (!res.ok) {
        throw new Error(`Supabase assets: ${await res.text()}`);
      }
    } else {
      throw new Error(`Supabase assets: ${errText}`);
    }
  }

  return await safeJson(res, [baseRow]);
}

async function syncBatchQuotes(sb, env, batchIndex, limit) {
  const assetsRes = await fetch(`${sb.url}/rest/v1/assets?is_active=eq.true&order=symbol.asc`, {
    headers: sb.headers,
  });
  const assets = await safeJson(assetsRes, []);
  if (!Array.isArray(assets) || !assets.length) {
    return { ok: false, error: "Keine aktiven Titel gefunden.", total: 0, hasMore: false };
  }

  const start = batchIndex * limit;
  const slice = assets.slice(start, start + limit);
  const rows = [];
  const missing = [];

  if (batchIndex === 0) {
    const fx = await fetchUsdEurFx();
    rows.push({ symbol: "USDEUR", price: fx.rate, currency: "EUR", source: fx.source });
  }

  for (const asset of slice) {
    const q = await fetchAssetQuote(asset, env);
    if (q) {
      rows.push({
        symbol: asset.symbol,
        price: q.price,
        currency: q.currency,
        source: `${q.source}-sync`,
      });
    } else {
      missing.push(asset.symbol);
    }
  }

  if (rows.length) {
    await fetch(`${sb.url}/rest/v1/price_snapshots`, {
      method: "POST",
      headers: { ...sb.headers, Prefer: "return=minimal" },
      body: JSON.stringify(rows),
    });
  }

  return {
    ok: true,
    batch: batchIndex,
    limit,
    total: assets.length,
    processed: slice.length,
    savedCount: rows.length,
    missing,
    hasMore: start + limit < assets.length,
  };
}

async function syncNewsBatch(sb, env, targetSymbol, batchIndex = 0, limit = 12) {
  const query = targetSymbol
    ? `${sb.url}/rest/v1/assets?symbol=eq.${encodeURIComponent(targetSymbol)}&limit=1`
    : `${sb.url}/rest/v1/assets?is_active=eq.true&order=symbol.asc`;
  const allAssets = await safeJson(await fetch(query, { headers: sb.headers }), []);
  const start = targetSymbol ? 0 : batchIndex * limit;
  const assets = targetSymbol ? allAssets : allAssets.slice(start, start + limit);

  const rows = [];
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);

  for (const asset of Array.isArray(assets) ? assets : []) {
    if (env.FINNHUB_API_KEY && asset.quote_provider === "finnhub") {
      try {
        const res = await fetch(
          `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(asset.provider_symbol || asset.symbol)}&from=${weekAgo}&to=${today}&token=${encodeURIComponent(env.FINNHUB_API_KEY)}`
        );
        const list = await safeJson(res, []);
        for (const item of (Array.isArray(list) ? list : []).slice(0, 3)) {
          if (!item.headline) continue;
          rows.push({
            symbol: asset.symbol,
            dedup_key: `${asset.symbol}-${hashString(String(item.headline))}`,
            published_at: item.datetime ? new Date(item.datetime * 1000).toISOString() : new Date().toISOString(),
            headline: String(item.headline).slice(0, 260),
            sentiment: "NEUTRAL",
            source: item.source || "Finnhub",
            url: item.url || null,
          });
        }
      } catch {}
    }
  }

  if (rows.length) {
    await fetch(`${sb.url}/rest/v1/news_events?on_conflict=dedup_key`, {
      method: "POST",
      headers: { ...sb.headers, Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify(rows),
    });
  }

  return {
    ok: true,
    batch: batchIndex,
    total: allAssets.length,
    syncedCount: rows.length,
    hasMore: !targetSymbol && start + limit < allAssets.length,
  };
}

async function broadcastAlertNotification(sb, env, payload) {
  let sentWebPush = 0;
  let pruned = 0;
  let failed = 0;
  const errors = [];

  if (!hasVapidConfig(env)) {
    return { sentWebPush, pruned, failed, errors: ["VAPID-Secrets fehlen im Worker."] };
  }

  const subsRes = await fetch(`${sb.url}/rest/v1/push_subscriptions?select=*`, {
    headers: sb.headers,
  });
  const subs = await safeJson(subsRes, []);

  for (const sub of Array.isArray(subs) ? subs : []) {
    if (sub.is_active === false || !sub.endpoint || !sub.p256dh || !sub.auth) continue;
    try {
      const pushReq = await buildPushPayload(
        {
          data: JSON.stringify(payload),
          options: {
            ttl: 3600,
            urgency: "high",
            topic: String(payload.tag || "portfolio").slice(0, 32).replace(/[^a-zA-Z0-9_-]/g, "_"),
          },
        },
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        {
          subject: env.VAPID_SUBJECT,
          publicKey: env.VAPID_PUBLIC_KEY,
          privateKey: env.VAPID_PRIVATE_KEY,
        }
      );

      const resp = await fetch(sub.endpoint, pushReq);
      if (resp.status >= 200 && resp.status < 300) {
        sentWebPush++;
      } else if (resp.status === 404 || resp.status === 410) {
        await fetch(`${sb.url}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(sub.endpoint)}`, {
          method: "DELETE",
          headers: sb.headers,
        });
        pruned++;
      } else {
        failed++;
        errors.push(`HTTP ${resp.status}`);
      }
    } catch (err) {
      failed++;
      errors.push(err?.message || "Push-Fehler");
    }
  }

  return { sentWebPush, pruned, failed, errors };
}

async function evaluateAndSendBackgroundAlerts(sb, env) {
  const [assetsRes, posRes, targetsRes, snapsRes, logsRes] = await Promise.all([
    fetch(`${sb.url}/rest/v1/assets?is_active=eq.true`, { headers: sb.headers }),
    fetch(`${sb.url}/rest/v1/user_positions?alert_enabled=eq.true`, { headers: sb.headers }),
    fetch(`${sb.url}/rest/v1/asset_targets?select=*`, { headers: sb.headers }),
    fetch(`${sb.url}/rest/v1/price_snapshots?select=symbol,price,currency,fetched_at&order=fetched_at.desc&limit=400`, {
      headers: sb.headers,
    }),
    fetch(`${sb.url}/rest/v1/alert_dispatch_log?select=dedup_key,sent_at&order=sent_at.desc&limit=200`, {
      headers: sb.headers,
    }),
  ]);

  const [assets, userPos, targets, snaps, logs] = await Promise.all([
    safeJson(assetsRes, []),
    safeJson(posRes, []),
    safeJson(targetsRes, []),
    safeJson(snapsRes, []),
    safeJson(logsRes, []),
  ]);
  if (!Array.isArray(assets) || !assets.length) return [];

  const assetMap = new Map(assets.map((a) => [a.symbol, a]));
  const targetMap = new Map((Array.isArray(targets) ? targets : []).map((t) => [t.symbol, t]));
  const snapMap = new Map();
  for (const s of Array.isArray(snaps) ? snaps : []) {
    if (!snapMap.has(s.symbol)) snapMap.set(s.symbol, s);
  }
  const logMap = new Map((Array.isArray(logs) ? logs : []).map((l) => [l.dedup_key, Date.parse(l.sent_at)]));

  const fxSnap = snapMap.get("USDEUR");
  const usdToEur = fxSnap && toNum(fxSnap.price) > 0.5 ? toNum(fxSnap.price) : 0.93;
  const nowMs = Date.now();
  const triggered = [];

  for (const pos of Array.isArray(userPos) ? userPos : []) {
    const asset = assetMap.get(pos.symbol);
    const snap = snapMap.get(pos.symbol);
    if (!asset || !snap) continue;
    const rawPx = toNum(snap.price);
    if (rawPx === null || rawPx <= 0) continue;

    const priceEur = Number((rawPx * currencyFactor(snap.currency || asset.currency, usdToEur)).toFixed(2));
    const target = targetMap.get(pos.symbol) || {};

    const evalRes = evaluatePositionStatus({
      priceEur,
      buyTargetEur: toNum(pos.buy_target_eur ?? target.buy_target_eur),
      sellTargetEur: toNum(pos.sell_target_eur ?? target.sell_target_eur),
      entryPriceEur: toNum(pos.entry_price_eur ?? asset.entry_price_eur),
      riskFloorEur: toNum(pos.risk_floor_eur ?? asset.risk_floor_eur),
    });

    if (!["KAUFEN", "VERKAUFEN", "RISIKO"].includes(evalRes.status)) continue;

    const dedupKey = `${pos.profile_id || DEFAULT_PROFILE}:${pos.symbol}:${evalRes.status}`;
    const lastSent = logMap.get(dedupKey) || 0;
    if (nowMs - lastSent < ALERT_COOLDOWN_MS) continue;

    const payload = {
      title: `${evalRes.status}: ${asset.name} (${asset.symbol})`,
      body: `[${pos.profile_id}] Kurs ${priceEur.toFixed(2)} € · ${evalRes.positionText}`,
      url: `./?profile=${encodeURIComponent(pos.profile_id || DEFAULT_PROFILE)}#${encodeURIComponent(asset.symbol)}`,
      tag: dedupKey,
    };

    const stats = await broadcastAlertNotification(sb, env, payload);
    if (stats.sentWebPush > 0) {
      await fetch(`${sb.url}/rest/v1/alert_dispatch_log?on_conflict=dedup_key`, {
        method: "POST",
        headers: { ...sb.headers, Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify([
          {
            dedup_key: dedupKey,
            symbol: asset.symbol,
            signal_code: evalRes.status,
            channel: "webpush",
            price_eur: priceEur,
            sent_at: new Date().toISOString(),
          },
        ]),
      }).catch(() => {});
      triggered.push({ profile: pos.profile_id, symbol: asset.symbol, status: evalRes.status, priceEur });
    }
  }
  return triggered;
}

function getTradingSessionHint() {
  const now = new Date();
  const h = Number(new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", hour12: false }).format(now));
  const m = Number(new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", minute: "2-digit" }).format(now));
  const t = h * 60 + m;
  if (t >= 930 && t <= 1050) return "US + Xetra offen (engster Spread)";
  if (t > 1050 && t <= 1320) return "US offen / DE-Späthandel";
  if (t >= 450 && t < 930) return "Nur EU-Handel (abgeleiteter US-Kurs)";
  return "Außerhalb Kernhandelszeit";
}

function hashString(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), min), max) : fallback;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const p = url.pathname;

    try {
      if (request.method === "GET" && p === "/push-config") {
        return jsonResponse({
          ok: true,
          webPushEnabled: hasVapidConfig(env),
          vapidPublicKey: env.VAPID_PUBLIC_KEY || null,
          ntfyFallbackEnabled: Boolean(env.NTFY_TOPIC),
        });
      }

      if (request.method === "GET" && p === "/search-asset") {
        const q = (url.searchParams.get("q") || "").trim();
        if (q.length < 2) return jsonResponse({ ok: false, error: "Suchbegriff zu kurz" }, 400);
        const yRes = await fetch(
          `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0`,
          { headers: { "User-Agent": "Mozilla/5.0" } }
        );
        const yData = await yRes.json().catch(() => ({}));
        const results = (yData?.quotes || [])
          .filter((item) => item.symbol && ["EQUITY", "ETF", "CRYPTOCURRENCY", "INDEX"].includes(item.quoteType))
          .map((item) => ({
            symbol: item.symbol,
            name: item.longname || item.shortname || item.symbol,
            exchange: item.exchDisp || item.exchange || "",
            type: item.quoteType,
            currency: String(item.symbol).endsWith(".DE") ? "EUR" : String(item.symbol).endsWith(".CO") ? "DKK" : "USD",
          }));
        return jsonResponse({ ok: true, results });
      }

      const sb = getSupabaseConfig(env);
      const profileId = getProfileId(request, url);

      if (request.method === "POST" && p === "/add-asset") {
        if (!checkPin(request, env)) return jsonResponse({ ok: false, error: "Ungültiger Schutz-PIN" }, 401);
        const body = await request.json().catch(() => ({}));
        if (!body.symbol) return jsonResponse({ ok: false, error: "Symbol fehlt" }, 400);
        const saved = await upsertAssetFlexible(sb, body);
        return jsonResponse({ ok: true, asset: saved });
      }

      if (request.method === "POST" && p === "/intake-wkn") {
        if (!checkPin(request, env)) return jsonResponse({ ok: false, error: "Ungültiger Schutz-PIN" }, 401);
        const body = await request.json().catch(() => ({}));
        const rawInput = String(body.wkn || body.query || body.symbol || "").trim().toUpperCase();
        const category = String(body.category || "ALLGEMEIN").trim().toUpperCase();
        const addToProfile = body.add_to_profile !== false;
        if (!rawInput) return jsonResponse({ ok: false, error: "WKN oder Suchbegriff fehlt" }, 400);

        const resolved = await resolveIdentifierToAsset(rawInput, env);
        const queueEntry = {
          profile_id: profileId,
          query_raw: rawInput,
          wkn: /^[A-Z0-9]{6}$/.test(rawInput) ? rawInput : null,
          isin: /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(rawInput) ? rawInput : null,
          category,
          resolved_symbol: resolved?.symbol || null,
          status: resolved ? "RESOLVED" : "NEEDS_SYMBOL",
          updated_at: new Date().toISOString(),
        };

        await fetch(`${sb.url}/rest/v1/asset_intake_queue`, {
          method: "POST",
          headers: { ...sb.headers, Prefer: "return=minimal" },
          body: JSON.stringify([queueEntry]),
        }).catch(() => {});

        if (!resolved) {
          return jsonResponse(
            {
              ok: false,
              needsSymbol: true,
              error: `WKN/Begriff "${rawInput}" konnte extern nicht automatisch aufgelöst werden. Bitte Ticker angeben.`,
            },
            404
          );
        }

        const saved = await upsertAssetFlexible(sb, {
          ...resolved,
          category,
          wkn: body.wkn ? String(body.wkn).trim().toUpperCase() : resolved.wkn,
        });

        if (addToProfile) {
          await fetch(`${sb.url}/rest/v1/user_positions?on_conflict=profile_id,symbol`, {
            method: "POST",
            headers: { ...sb.headers, Prefer: "resolution=merge-duplicates,return=minimal" },
            body: JSON.stringify([
              {
                profile_id: profileId,
                symbol: resolved.symbol,
                is_owned: false,
                alert_enabled: false,
                updated_at: new Date().toISOString(),
              },
            ]),
          }).catch(() => {});
        }

        const q = await fetchAssetQuote(resolved, env);
        if (q) {
          await fetch(`${sb.url}/rest/v1/price_snapshots`, {
            method: "POST",
            headers: { ...sb.headers, Prefer: "return=minimal" },
            body: JSON.stringify([
              { symbol: resolved.symbol, price: q.price, currency: q.currency, source: `${q.source}-intake` },
            ]),
          }).catch(() => {});
        }

        return jsonResponse({ ok: true, resolved, asset: saved, quote: q || null });
      }

      if (request.method === "POST" && (p === "/push-subscribe" || p === "/push/subscribe")) {
        const body = await request.json().catch(() => ({}));
        const sub = body?.subscription || body;
        const endpoint = String(sub?.endpoint || "").trim();
        const p256dh = String(sub?.keys?.p256dh || "").trim();
        const auth = String(sub?.keys?.auth || "").trim();

        if (!endpoint.startsWith("https://") || !p256dh || !auth) {
          return jsonResponse({ ok: false, error: "Ungültige Push-Subscription" }, 400);
        }

        if (body.oldEndpoint && body.oldEndpoint !== endpoint) {
          await fetch(`${sb.url}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(body.oldEndpoint)}`, {
            method: "DELETE",
            headers: sb.headers,
          }).catch(() => {});
        }

        let res = await fetch(`${sb.url}/rest/v1/push_subscriptions?on_conflict=endpoint`, {
          method: "POST",
          headers: { ...sb.headers, Prefer: "resolution=merge-duplicates,return=representation" },
          body: JSON.stringify([
            {
              endpoint,
              p256dh,
              auth,
              user_agent: (request.headers.get("User-Agent") || "").slice(0, 220),
              is_active: true,
              last_seen_at: new Date().toISOString(),
            },
          ]),
        });

        if (!res.ok) {
          res = await fetch(`${sb.url}/rest/v1/push_subscriptions?on_conflict=endpoint`, {
            method: "POST",
            headers: { ...sb.headers, Prefer: "resolution=merge-duplicates,return=representation" },
            body: JSON.stringify([{ endpoint, p256dh, auth }]),
          });
        }

        if (!res.ok) {
          return jsonResponse({ ok: false, error: `Supabase push_subscriptions: ${await res.text()}` }, 500);
        }
        return jsonResponse({ ok: true, message: "Push-Abo gespeichert" });
      }

      if (request.method === "POST" && (p === "/push-test" || p === "/push/test")) {
        if (!checkPin(request, env)) return jsonResponse({ ok: false, error: "Ungültiger Schutz-PIN" }, 401);
        const stats = await broadcastAlertNotification(sb, env, {
          title: "Portfolio-Test-Alarm",
          body: `Hintergrund-Push aktiv (Profil: ${profileId}).`,
          url: `./?profile=${encodeURIComponent(profileId)}`,
          tag: "portfolio-test",
        });
        return jsonResponse({ ok: true, ...stats });
      }

      if (request.method === "GET" && p === "/dashboard") {
        const [assetsRes, posRes, targetsRes, reportsRes, snapsRes, newsRes, todosRes] = await Promise.all([
          fetch(`${sb.url}/rest/v1/assets?is_active=eq.true&order=symbol.asc`, { headers: sb.headers }),
          fetch(`${sb.url}/rest/v1/user_positions?profile_id=eq.${encodeURIComponent(profileId)}`, { headers: sb.headers }),
          fetch(`${sb.url}/rest/v1/asset_targets?select=*`, { headers: sb.headers }),
          fetch(`${sb.url}/rest/v1/financial_reports?select=*`, { headers: sb.headers }),
          fetch(`${sb.url}/rest/v1/price_snapshots?select=symbol,price,currency,source,fetched_at&order=fetched_at.desc&limit=600`, {
            headers: sb.headers,
          }),
          fetch(`${sb.url}/rest/v1/news_events?select=*&order=published_at.desc&limit=300`, { headers: sb.headers }),
          fetch(
            `${sb.url}/rest/v1/depot_todos?profile_id=eq.${encodeURIComponent(profileId)}&select=*&order=is_done.asc,due_date.asc.nullslast,created_at.desc`,
            { headers: sb.headers }
          ),
        ]);

        if (!assetsRes.ok) {
          return jsonResponse({ ok: false, error: `Supabase assets: ${await assetsRes.text()}` }, 500);
        }

        const [assets, userPos, targets, reports, snaps, news, todos] = await Promise.all([
          safeJson(assetsRes, []),
          safeJson(posRes, []),
          safeJson(targetsRes, []),
          safeJson(reportsRes, []),
          safeJson(snapsRes, []),
          safeJson(newsRes, []),
          safeJson(todosRes, []),
        ]);

        const posMap = new Map((Array.isArray(userPos) ? userPos : []).map((u) => [u.symbol, u]));
        const targetMap = new Map((Array.isArray(targets) ? targets : []).map((t) => [t.symbol, t]));
        const reportMap = new Map((Array.isArray(reports) ? reports : []).map((r) => [r.symbol, r]));
        const latestSnapMap = new Map();
        for (const s of Array.isArray(snaps) ? snaps : []) {
          if (!latestSnapMap.has(s.symbol)) latestSnapMap.set(s.symbol, s);
        }

        const fxObj = latestSnapMap.get("USDEUR");
        const usdToEur = fxObj && toNum(fxObj.price) > 0.5 ? toNum(fxObj.price) : 0.93;

        const items = (Array.isArray(assets) ? assets : []).map((asset) => {
          const pos = posMap.get(asset.symbol) || null;
          const snap = latestSnapMap.get(asset.symbol) || null;
          const target = targetMap.get(asset.symbol) || null;
          const report = reportMap.get(asset.symbol) || null;

          const rawPrice = snap ? toNum(snap.price) : null;
          const rawCurrency = snap?.currency || asset.currency || "USD";
          const factor = currencyFactor(rawCurrency, usdToEur);
          const priceEur = rawPrice !== null && rawPrice > 0 ? Number((rawPrice * factor).toFixed(2)) : null;

          const buyTargetEur = toNum(pos?.buy_target_eur ?? target?.buy_target_eur);
          const sellTargetEur = toNum(pos?.sell_target_eur ?? target?.sell_target_eur);
          const entryPriceEur = toNum(pos?.entry_price_eur ?? asset.entry_price_eur);
          const riskFloorEur = toNum(pos?.risk_floor_eur ?? asset.risk_floor_eur);

          const evalRes = evaluatePositionStatus({
            priceEur,
            buyTargetEur,
            sellTargetEur,
            entryPriceEur,
            riskFloorEur,
          });

          const w52LowRaw = toNum(asset.week52_low);
          const w52HighRaw = toNum(asset.week52_high);
          const w52LowEur = w52LowRaw !== null ? Number((w52LowRaw * factor).toFixed(2)) : null;
          const w52HighEur = w52HighRaw !== null ? Number((w52HighRaw * factor).toFixed(2)) : null;
          const w52PosPct =
            priceEur !== null && w52LowEur !== null && w52HighEur !== null && w52HighEur > w52LowEur
              ? Number((((priceEur - w52LowEur) / (w52HighEur - w52LowEur)) * 100).toFixed(1))
              : null;

          return {
            ...asset,
            is_owned: Boolean(pos?.is_owned),
            alert_enabled: Boolean(pos?.alert_enabled),
            latest_price: rawPrice,
            latest_currency: rawCurrency,
            price_eur: priceEur,
            price_source: snap?.source || null,
            price_fetched_at: snap?.fetched_at || null,
            buy_target_eur: buyTargetEur,
            sell_target_eur: sellTargetEur,
            entry_price_eur: entryPriceEur,
            risk_floor_eur: riskFloorEur,
            target_note: pos?.target_note ?? target?.target_note ?? null,
            action_status: evalRes.status,
            position_text: evalRes.positionText,
            week52_low_eur: w52LowEur,
            week52_high_eur: w52HighEur,
            week52_pos_pct: w52PosPct,
            report: report || null,
          };
        });

        return jsonResponse({
          ok: true,
          profile_id: profileId,
          fx: { usd_to_eur: Number(usdToEur.toFixed(4)), updated_at: fxObj?.fetched_at || null },
          counts: {
            total: items.length,
            owned: items.filter((i) => i.is_owned).length,
            buy: items.filter((i) => i.action_status === "KAUFEN").length,
            hold: items.filter((i) => i.action_status === "HALTEN").length,
            sell: items.filter((i) => i.action_status === "VERKAUFEN").length,
            risk: items.filter((i) => i.action_status === "RISIKO").length,
          },
          items,
          news: Array.isArray(news) ? news : [],
          todos: Array.isArray(todos) ? todos : [],
        });
      }

      if (request.method === "POST" && p === "/toggle-owned") {
        if (!checkPin(request, env)) return jsonResponse({ ok: false, error: "Ungültiger Schutz-PIN" }, 401);
        const body = await request.json();
        const symbol = String(body.symbol || "").trim();
        if (!symbol) return jsonResponse({ ok: false, error: "symbol fehlt" }, 400);
        const pid = getProfileId(request, url, body);

        const existingRes = await fetch(
          `${sb.url}/rest/v1/user_positions?profile_id=eq.${encodeURIComponent(pid)}&symbol=eq.${encodeURIComponent(symbol)}&limit=1`,
          { headers: sb.headers }
        );
        const existing = (await safeJson(existingRes, []))?.[0] || {};

        const row = {
          profile_id: pid,
          symbol,
          is_owned: typeof body.is_owned === "boolean" ? body.is_owned : Boolean(existing.is_owned),
          alert_enabled: typeof body.alert_enabled === "boolean" ? body.alert_enabled : Boolean(existing.alert_enabled),
          entry_price_eur: body.entry_price_eur !== undefined ? toNum(body.entry_price_eur) : existing.entry_price_eur ?? null,
          risk_floor_eur: body.risk_floor_eur !== undefined ? toNum(body.risk_floor_eur) : existing.risk_floor_eur ?? null,
          buy_target_eur: existing.buy_target_eur ?? null,
          sell_target_eur: existing.sell_target_eur ?? null,
          updated_at: new Date().toISOString(),
        };

        const res = await fetch(`${sb.url}/rest/v1/user_positions?on_conflict=profile_id,symbol`, {
          method: "POST",
          headers: { ...sb.headers, Prefer: "resolution=merge-duplicates,return=representation" },
          body: JSON.stringify([row]),
        });
        if (!res.ok) {
          return jsonResponse({ ok: false, error: `Supabase user_positions: ${await res.text()}` }, res.status);
        }
        return jsonResponse({ ok: true, data: await safeJson(res, null) });
      }

      if (request.method === "POST" && p === "/targets") {
        if (!checkPin(request, env)) return jsonResponse({ ok: false, error: "Ungültiger Schutz-PIN" }, 401);
        const body = await request.json();
        const symbol = String(body.symbol || "").trim();
        if (!symbol) return jsonResponse({ ok: false, error: "symbol fehlt" }, 400);
        const pid = getProfileId(request, url, body);

        const existingRes = await fetch(
          `${sb.url}/rest/v1/user_positions?profile_id=eq.${encodeURIComponent(pid)}&symbol=eq.${encodeURIComponent(symbol)}&limit=1`,
          { headers: sb.headers }
        );
        const existing = (await safeJson(existingRes, []))?.[0] || {};

        const row = {
          profile_id: pid,
          symbol,
          is_owned: Boolean(existing.is_owned),
          alert_enabled: Boolean(existing.alert_enabled),
          entry_price_eur: existing.entry_price_eur ?? null,
          risk_floor_eur: existing.risk_floor_eur ?? null,
          buy_target_eur: toNum(body.buy_target_eur),
          sell_target_eur: toNum(body.sell_target_eur),
          target_note: body.target_note ? String(body.target_note).slice(0, 300) : existing.target_note ?? null,
          updated_at: new Date().toISOString(),
        };

        const res = await fetch(`${sb.url}/rest/v1/user_positions?on_conflict=profile_id,symbol`, {
          method: "POST",
          headers: { ...sb.headers, Prefer: "resolution=merge-duplicates,return=representation" },
          body: JSON.stringify([row]),
        });
        if (!res.ok) {
          return jsonResponse({ ok: false, error: `Supabase user_positions targets: ${await res.text()}` }, res.status);
        }
        return jsonResponse({ ok: true, saved: await safeJson(res, null) });
      }

      if (request.method === "GET" && p === "/todos") {
        const res = await fetch(
          `${sb.url}/rest/v1/depot_todos?profile_id=eq.${encodeURIComponent(profileId)}&select=*&order=is_done.asc,due_date.asc.nullslast,created_at.desc`,
          { headers: sb.headers }
        );
        return jsonResponse({ ok: res.ok, items: await safeJson(res, []) }, res.ok ? 200 : res.status);
      }

      if (request.method === "POST" && p === "/todos") {
        if (!checkPin(request, env)) return jsonResponse({ ok: false, error: "Ungültiger Schutz-PIN" }, 401);
        const body = await request.json();
        const pid = getProfileId(request, url, body);
        if (body.id && typeof body.is_done === "boolean") {
          const res = await fetch(`${sb.url}/rest/v1/depot_todos?id=eq.${encodeURIComponent(body.id)}`, {
            method: "PATCH",
            headers: { ...sb.headers, Prefer: "return=representation" },
            body: JSON.stringify({ is_done: body.is_done, updated_at: new Date().toISOString() }),
          });
          return jsonResponse({ ok: res.ok, data: await safeJson(res, null) }, res.ok ? 200 : res.status);
        }

        const title = String(body.title || "").trim();
        if (title.length < 2) return jsonResponse({ ok: false, error: "Titel zu kurz" }, 400);
        const res = await fetch(`${sb.url}/rest/v1/depot_todos`, {
          method: "POST",
          headers: { ...sb.headers, Prefer: "return=representation" },
          body: JSON.stringify([
            {
              profile_id: pid,
              symbol: body.symbol ? String(body.symbol).trim() : null,
              title: title.slice(0, 240),
              category: ["KAUFEN", "VERKAUFEN", "RISIKO", "PRUEFEN"].includes(body.category) ? body.category : "PRUEFEN",
              due_date: body.due_date || null,
            },
          ]),
        });
        return jsonResponse({ ok: res.ok, data: await safeJson(res, null) }, res.ok ? 201 : res.status);
      }

      if (request.method === "DELETE" && p === "/todos") {
        if (!checkPin(request, env)) return jsonResponse({ ok: false, error: "Ungültiger Schutz-PIN" }, 401);
        const id = url.searchParams.get("id");
        if (!id) return jsonResponse({ ok: false, error: "id fehlt" }, 400);
        const res = await fetch(`${sb.url}/rest/v1/depot_todos?id=eq.${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: sb.headers,
        });
        return jsonResponse({ ok: res.ok }, res.ok ? 200 : res.status);
      }

      if (request.method === "GET" && p === "/dual-quote") {
        const sym = (url.searchParams.get("symbol") || "").trim();
        const assets = await safeJson(
          await fetch(`${sb.url}/rest/v1/assets?symbol=eq.${encodeURIComponent(sym)}&limit=1`, { headers: sb.headers }),
          []
        );
        const asset = assets?.[0];
        if (!asset) return jsonResponse({ ok: false, error: "Nicht gefunden" }, 404);

        const [fxObj, usQuote, euQuote] = await Promise.all([
          fetchUsdEurFx(),
          fetchAssetQuote(asset, env),
          fetchYahooQuote(asset.eu_provider_symbol || (sym.endsWith(".DE") ? sym : null), "EUR"),
        ]);
        const usdToEur = fxObj?.rate || 0.93;
        const usInEur = usQuote ? Number((usQuote.price * currencyFactor(usQuote.currency, usdToEur)).toFixed(2)) : null;

        return jsonResponse({
          ok: true,
          symbol: sym,
          fx: { usd_to_eur: usdToEur, source: fxObj?.source || "fallback" },
          sessionHint: getTradingSessionHint(),
          usQuote: usQuote ? { ...usQuote, price_eur: usInEur } : null,
          euQuote: euQuote ? { ...euQuote, price_eur: euQuote.price } : null,
        });
      }

      if (request.method === "GET" && p === "/disruptors") {
        const [assetsRes, metricsRes] = await Promise.all([
          fetch(`${sb.url}/rest/v1/assets?strategy_bucket=eq.DISRUPTOR&order=symbol.asc`, { headers: sb.headers }),
          fetch(`${sb.url}/rest/v1/disruptor_metrics?select=*&order=early_indicator_score.desc`, { headers: sb.headers }),
        ]);
        const [assets, metrics] = await Promise.all([safeJson(assetsRes, []), safeJson(metricsRes, [])]);
        const map = new Map((Array.isArray(assets) ? assets : []).map((a) => [a.symbol, a]));
        return jsonResponse({
          ok: true,
          items: (Array.isArray(metrics) ? metrics : []).map((m) => ({ ...m, asset: map.get(m.symbol) || null })),
        });
      }

      if ((request.method === "GET" || request.method === "POST") && p === "/sync-quotes") {
        const batch = clampInt(url.searchParams.get("batch"), 0, 0, 20);
        const limit = clampInt(url.searchParams.get("limit"), 10, 1, 15);
        const result = await syncBatchQuotes(sb, env, batch, limit);
        const alerts = !result.hasMore ? await evaluateAndSendBackgroundAlerts(sb, env) : [];
        return jsonResponse({ ...result, alertsTriggered: alerts });
      }

      if ((request.method === "GET" || request.method === "POST") && p === "/sync-news") {
        const sym = (url.searchParams.get("symbol") || "").trim();
        const batch = clampInt(url.searchParams.get("batch"), 0, 0, 20);
        const limit = clampInt(url.searchParams.get("limit"), 12, 1, 20);
        const result = await syncNewsBatch(sb, env, sym, batch, limit);
        return jsonResponse(result);
      }

      if (request.method === "GET" && p === "/history") {
        const sym = (url.searchParams.get("symbol") || "").trim();
        const rangeKey = (url.searchParams.get("range") || "1y").toLowerCase();
        const assets = await safeJson(
          await fetch(`${sb.url}/rest/v1/assets?symbol=eq.${encodeURIComponent(sym)}&limit=1`, { headers: sb.headers }),
          []
        );
        const asset = assets?.[0];
        if (!asset) return jsonResponse({ ok: false, error: "Nicht gefunden" }, 404);

        const ySym = asset.quote_provider === "finnhub_crypto" ? `${asset.symbol}-USD` : asset.provider_symbol || asset.symbol;
        const rangeMap = {
          "1d": { range: "1d", interval: "5m" },
          "1w": { range: "5d", interval: "30m" },
          "1y": { range: "1y", interval: "1d" },
          max: { range: "max", interval: "1wk" },
        };
        const cfg = rangeMap[rangeKey] || rangeMap["1y"];

        const yRes = await fetch(
          `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySym)}?range=${cfg.range}&interval=${cfg.interval}`,
          { headers: { "User-Agent": "Mozilla/5.0" } }
        );
        const yData = await yRes.json();
        const result = yData?.chart?.result?.[0];
        if (!yRes.ok || !result?.timestamp) {
          return jsonResponse({ ok: false, error: "Keine Historie verfügbar" }, 502);
        }

        const adj = result.indicators?.adjclose?.[0]?.adjclose;
        const closes = result.indicators?.quote?.[0]?.close || [];
        const series = [];
        for (let i = 0; i < result.timestamp.length; i++) {
          const c = toNum(adj?.[i] ?? closes[i]);
          if (c !== null && c > 0) {
            const d = new Date(result.timestamp[i] * 1000);
            const label =
              rangeKey === "1d"
                ? d.toLocaleTimeString("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit" })
                : rangeKey === "1w"
                ? d.toLocaleString("de-DE", { timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
                : d.toISOString().slice(0, 10);
            series.push({
              ts: result.timestamp[i],
              date: label,
              close: Number(c.toFixed(4)),
            });
          }
        }
        return jsonResponse({
          ok: true,
          symbol: sym,
          range: rangeKey,
          currency: result.meta?.currency || asset.currency || "USD",
          series,
        });
      }

      return jsonResponse({ ok: false, error: `Not found: ${p}` }, 404);
    } catch (err) {
      return jsonResponse({ ok: false, error: err?.message || "Interner Fehler" }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const sb = getSupabaseConfig(env);
        const now = new Date(event.scheduledTime || Date.now());
        const slot = Math.floor(now.getUTCMinutes() / 15) % 4;
        await syncBatchQuotes(sb, env, slot, 12);
        if (now.getUTCMinutes() === 0) {
          await syncNewsBatch(sb, env, "", 0, 15);
        }
        await evaluateAndSendBackgroundAlerts(sb, env);
      })()
    );
  },
};
