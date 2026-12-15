// Cloudflare Worker for estra7ah.qhomady.workers.dev.
//
// Static files (the download page, APKs, /admin/) are served straight from
// the repo; this script only answers /admin/api/*, which has no file.
//
// Secrets (Worker > Settings > Variables and Secrets, type "Secret"; never in
// this public repo):
//   ADMIN_EMAIL               login email for /admin
//   ADMIN_PASSWORD            login password for /admin
//   FIREBASE_SERVICE_ACCOUNT  the Firebase service-account JSON

const TOPIC = "app-updates";
const SESSION_HOURS = 12;
const enc = new TextEncoder();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/admin/api/")) {
      return env.ASSETS.fetch(request);
    }
    try {
      return await route(url.pathname.slice("/admin/api/".length), request, env);
    } catch (error) {
      return json({ error: "خطأ في الخادم: " + (error?.message || error) }, 500);
    }
  },
};

async function route(path, request, env) {
  if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) {
    return json({ error: "لم تُضبط بيانات الدخول في Cloudflare (ADMIN_EMAIL و ADMIN_PASSWORD)." }, 503);
  }
  if (path === "login" && request.method === "POST") return login(request, env);
  if (!(await authorized(request, env))) {
    return json({ error: "انتهت الجلسة. سجّل الدخول من جديد." }, 401);
  }
  if (path === "status" && request.method === "GET") return status(request, env);
  if (path === "send" && request.method === "POST") return send(request, env);
  return json({ error: "غير موجود" }, 404);
}

// ---- login and sessions ----------------------------------------------------

async function login(request, env) {
  const body = await request.json().catch(() => ({}));
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  const ok =
    (await sameSecret(email, String(env.ADMIN_EMAIL).trim().toLowerCase())) &
    (await sameSecret(password, String(env.ADMIN_PASSWORD)));
  if (!ok) {
    // Slows guessing; Cloudflare's own rate limiting can be added later.
    await new Promise((r) => setTimeout(r, 900));
    return json({ error: "البريد أو كلمة المرور غير صحيحة." }, 401);
  }
  const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  const payload = b64url(enc.encode(JSON.stringify({ exp })));
  return json({ token: `${payload}.${await sign(payload, env)}`, exp });
}

async function authorized(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const [payload, mac] = token.split(".");
  if (!payload || !mac) return false;
  if (!(await sameSecret(mac, await sign(payload, env)))) return false;
  try {
    const { exp } = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
    return typeof exp === "number" && exp > Date.now();
  } catch {
    return false;
  }
}

// Session key from the login secrets: changing the password ends every session.
async function sign(payload, env) {
  const key = await crypto.subtle.importKey(
    "raw",
    await crypto.subtle.digest("SHA-256", enc.encode(`estra7ah-admin|${env.ADMIN_EMAIL}|${env.ADMIN_PASSWORD}`)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(payload))));
}

// Constant-time comparison of two strings (hashed to equal length first).
async function sameSecret(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

// ---- status ----------------------------------------------------------------

async function status(request, env) {
  let release = null;
  try {
    const r = await env.ASSETS.fetch(new URL("/app_release.json", request.url));
    if (r.ok) {
      const c = await r.json();
      release = { versionName: c.versionName, versionCode: c.versionCode, required: !!c.required, maintenance: !!c.maintenance };
    }
  } catch {}
  let firebase = "ok";
  try {
    await googleToken(env);
  } catch (e) {
    firebase = e.message;
  }
  return json({ release, firebase, topic: TOPIC });
}

// ---- sending ---------------------------------------------------------------

async function send(request, env) {
  const body = await request.json().catch(() => ({}));
  const kind = body.kind === "update" ? "update" : "message";
  const title = String(body.title || "").trim().slice(0, 120) || "استراحة";
  const text = String(body.body || "").trim().slice(0, 900);
  if (kind === "message" && !text) return json({ error: "اكتب نص الرسالة." }, 400);

  const data =
    kind === "update"
      ? { type: "app_update" }
      : { type: "message", title, body: text };
  const message = {
    topic: TOPIC,
    notification: { title, body: text || "يتوفر تحديث جديد لاستراحة." },
    data,
    android: { priority: "HIGH", ttl: "86400s" },
  };

  const { token, projectId } = await googleToken(env);
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  });
  const result = await r.json().catch(() => ({}));
  if (!r.ok) {
    return json({ error: "رفض Firebase الإرسال: " + (result?.error?.message || r.status) }, 502);
  }
  return json({ ok: true, id: result.name, kind, title, body: text, sentAt: Date.now() });
}

// Google OAuth token for FCM, signed with the service account (RS256 JWT).
async function googleToken(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) throw new Error("لم يُضف FIREBASE_SERVICE_ACCOUNT في Cloudflare.");
  let sa;
  try {
    sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT ليس JSON صحيحاً.");
  }
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claim = b64url(
    enc.encode(
      JSON.stringify({
        iss: sa.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: "https://oauth2.googleapis.com/token",
        iat: now,
        exp: now + 3600,
      }),
    ),
  );
  const pem = String(sa.private_key || "").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(`${head}.${claim}`));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${head}.${claim}.${b64url(new Uint8Array(sig))}`,
    }),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok || !out.access_token) throw new Error("رفضت Google مفتاح Firebase: " + (out.error_description || out.error || r.status));
  return { token: out.access_token, projectId: sa.project_id };
}

// ---- helpers ---------------------------------------------------------------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(s + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
}
