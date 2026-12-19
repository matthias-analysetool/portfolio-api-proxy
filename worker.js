import { buildPushPayload, vapidHelper } from "@block65/webcrypto-web-push";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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
  const missing = [
    "SUPABASE_URL",
    "SUPABASE_SECRET_KEY",
    "VAPID_PUBLIC_KEY",
    "VAPID_PRIVATE_KEY",
    "VAPID_SUBJECT",
  ].filter((key) => !env[key]);

  return missing;
}

async function supabaseRequest(env, path, options = {}) {
  const baseUrl = env.SUPABASE_URL.replace(/\/+$/, "");
  const url = `${baseUrl}/rest/v1/${path}`;

  const res = await fetch(url, {
    ...options,
    headers: {
      apikey: env.SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(options.headers || {}),
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Supabase error ${res.status}: ${body}`);
  }

  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function sendWebPush(subscription, payloadObj, env) {
  const vapid = {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
  };

  const payload = await buildPushPayload(
    {
      data: JSON.stringify(payloadObj),
      options: {
        TTL: 3600,
        urgency: "normal",
      },
    },
    subscription,
    vapid
  );

  const res = await fetch(subscription.endpoint, {
    method: payload.method,
    headers: payload.headers,
    body: payload.body,
  });

  return {
    ok: res.ok,
    status: res.status,
    endpoint: subscription.endpoint,
  };
}

async function handlePushSubscribe(request, env) {
  const body = await request.json().catch(() => null);
  const subscription = body?.subscription;

  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    return jsonResponse({ ok: false, error: "Invalid push subscription" }, 400);
  }

  // Passe den Tabellennamen (z. B. push_subscriptions) an dein Supabase-Schema an.
  const rows = await supabaseRequest(env, "push_subscriptions?on_conflict=endpoint", {
    method: "POST",
    headers: {
      Prefer: "resolution=merge-duplicates,return=representation",
    },
    body: JSON.stringify({
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
      user_agent: request.headers.get("User-Agent") || "",
      updated_at: new Date().toISOString(),
    }),
  });

  return jsonResponse({ ok: true, saved: Array.isArray(rows) ? rows.length : 1 });
}

async function handlePushTest(request, env) {
  const body = await request.json().catch(() => ({}));
  const targetEndpoint = body?.endpoint;

  const query = targetEndpoint
    ? `push_subscriptions?endpoint=eq.${encodeURIComponent(targetEndpoint)}`
    : "push_subscriptions?limit=20";

  const subscriptions = await supabaseRequest(env, query, { method: "GET" });
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
    return jsonResponse({ ok: false, error: "No subscriptions found" }, 404);
  }

  const results = [];
  for (const row of subscriptions) {
    const sub = {
      endpoint: row.endpoint,
      keys: {
        p256dh: row.p256dh,
        auth: row.auth,
      },
    };
    try {
      const sent = await sendWebPush(
        sub,
        {
          title: body?.title || "Portfolio Alert",
          body: body?.body || "Test-Benachrichtigung vom Cloudflare Worker.",
          url: body?.url || "/",
        },
        env
      );
      results.push(sent);
    } catch (err) {
      results.push({ ok: false, endpoint: row.endpoint, error: String(err) });
    }
  }

  return jsonResponse({ ok: true, results });
}

async function runScheduledCheck(env) {
  const missing = validateEnv(env);
  if (missing.length > 0) {
    console.error("Missing env vars:", missing.join(", "));
    return;
  }

  // Optional: Hier deine Kurs-/Signalprüfung einhängen und bei Treffer Subscriptions laden.
  const subscriptions = await supabaseRequest(env, "push_subscriptions?limit=50", {
    method: "GET",
  });

  if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
    return;
  }

  // Beispiel: Nur auslösen, wenn du eine Alert-Logik ergänzt hast.
  void vapidHelper;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const missing = validateEnv(env);
    if (missing.length > 0) {
      return jsonResponse(
        { ok: false, error: `Missing environment variables: ${missing.join(", ")}` },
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

      if (request.method === "POST" && url.pathname === "/push-subscribe") {
        return await handlePushSubscribe(request, env);
      }

      if (request.method === "POST" && url.pathname === "/push-test") {
        return await handlePushTest(request, env);
      }

      return jsonResponse({ ok: false, error: "Not found" }, 404);
    } catch (err) {
      return jsonResponse({ ok: false, error: String(err) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledCheck(env));
  },
};
