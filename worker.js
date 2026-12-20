import { buildPushPayload } from "@block65/webcrypto-web-push";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function validateEnv(env) {
  const required = [
    "SUPABASE_URL",
    "SUPABASE_SECRET_KEY",
    "VAPID_PUBLIC_KEY",
    "VAPID_PRIVATE_KEY",
    "VAPID_SUBJECT",
  ];
  return required.filter((key) => !env[key]);
}

async function supabaseRequest(env, path, options = {}) {
  const baseUrl = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: env.SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(options.headers || {}),
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Supabase ${response.status}: ${errorText}`);
  }

  if (response.status === 204) {
    return null;
  }
  return response.json();
}

async function sendWebPush(subscription, payload, env) {
  const vapid = {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
  };

  const pushMessage = await buildPushPayload(
    {
      data: JSON.stringify(payload),
      options: { TTL: 3600 },
    },
    subscription,
    vapid
  );

  const response = await fetch(subscription.endpoint, {
    method: "POST",
    headers: pushMessage.headers,
    body: pushMessage.body,
  });

  return {
    ok: response.ok,
    status: response.status,
  };
}

async function broadcastAlertNotification(env, payload) {
  const subscriptions = await supabaseRequest(env, "push_subscriptions?select=*");
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
    return [];
  }

  const results = [];
  for (const row of subscriptions) {
    const subscription = {
      endpoint: row.endpoint,
      keys: {
        p256dh: row.p256dh,
        auth: row.auth,
      },
    };
    const res = await sendWebPush(subscription, payload, env);
    results.push({ endpoint: row.endpoint, ...res });
  }
  return results;
}

async function handlePushSubscribe(request, env) {
  const body = await request.json();
  const sub = body?.subscription || body;
  const endpoint = sub?.endpoint;
  const p256dh = sub?.keys?.p256dh;
  const auth = sub?.keys?.auth;

  if (!endpoint || !p256dh || !auth) {
    return jsonResponse({ ok: false, error: "Invalid push subscription" }, 400);
  }

  const rows = await supabaseRequest(
    env,
    "push_subscriptions?on_conflict=endpoint",
    {
      method: "POST",
      body: JSON.stringify([{ endpoint, p256dh, auth }]),
    }
  );
  return jsonResponse({ ok: true, subscription: rows?.[0] || null });
}

async function handlePushTest(env) {
  const results = await broadcastAlertNotification(env, {
    title: "Portfolio Dashboard",
    body: "Test-Benachrichtigung vom Worker ist aktiv.",
    url: "https://matthias-analysetool.github.io/portfolio-dashboard/",
  });
  return jsonResponse({ ok: true, sent: results.length, results });
}

async function runScheduledCheck(env) {
  const assets = await supabaseRequest(
    env,
    "assets?select=*&alert_enabled=eq.true"
  );
  if (!Array.isArray(assets) || assets.length === 0) {
    return;
  }

  const subscriptions = await supabaseRequest(env, "push_subscriptions?select=*");
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
    return;
  }

  for (const asset of assets) {
    await supabaseRequest(env, "alert_dispatch_log", {
      method: "POST",
      body: JSON.stringify([
        {
          asset_id: asset.id ?? null,
          symbol: asset.symbol ?? asset.ticker ?? null,
          status: "checked",
        },
      ]),
    });
  }
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const missing = validateEnv(env);
    if (missing.length > 0) {
      return jsonResponse(
        {
          ok: false,
          error: `Missing environment variables: ${missing.join(", ")}`,
        },
        500
      );
    }

    const url = new URL(request.url);

    try {
      if (request.method === "GET" && url.pathname === "/push-config") {
        return jsonResponse({
          ok: true,
          vapidPublicKey: env.VAPID_PUBLIC_KEY,
        });
      }

      if (request.method === "GET" && url.pathname === "/dashboard") {
        const assets = await supabaseRequest(env, "assets?select=*");
        const todos = await supabaseRequest(env, "depot_todos?select=*");
        return jsonResponse({
          ok: true,
          assets: Array.isArray(assets) ? assets : [],
          todos: Array.isArray(todos) ? todos : [],
        });
      }

      if (
        request.method === "POST" &&
        (url.pathname === "/push-subscribe" || url.pathname === "/push/subscribe")
      ) {
        return await handlePushSubscribe(request, env);
      }

      if (
        request.method === "POST" &&
        (url.pathname === "/push-test" || url.pathname === "/push/test")
      ) {
        return await handlePushTest(env);
      }

      return jsonResponse({ ok: false, error: "Not found" }, 404);
    } catch (err) {
      return jsonResponse(
        { ok: false, error: err?.message || "Internal worker error" },
        500
      );
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runScheduledCheck(env));
  },
};
```[cite: 12]

Nach dem Commit auf `main` deployt Cloudflare automatisch neu; danach ist der `404` auf `/push-subscribe` weg[cite: 6, 7, 12]. Falls im Dashboard danach immer noch `0 Titel` steht, schick mir kurz die `fetch`-Zeile aus deiner `index.html` im Repo `portfolio-dashboard`[cite: 5].
