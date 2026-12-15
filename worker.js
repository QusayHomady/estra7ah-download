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
//   GITHUB_TOKEN              fine-grained token for QusayHomady/estra7ah-download
//                             only, permission Contents: read and write. Used to
//                             turn maintenance on and off in app_release.json.

const TOPIC = "app-updates";
const REPO = "QusayHomady/estra7ah-download";
const RELEASE_FILE = "app_release.json";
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
  if (path === "maintenance" && request.method === "POST") return maintenance(request, env);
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
  let github = "ok";
  let cfg = null;
  if (env.GITHUB_TOKEN) {
    try {
      cfg = (await readReleaseFile(env)).cfg;
    } catch (e) {
      github = e.message;
    }
  } else {
    github = "لم يُضف GITHUB_TOKEN في Cloudflare.";
  }
  if (!cfg) {
    try {
      const r = await env.ASSETS.fetch(new URL("/" + RELEASE_FILE, request.url));
      if (r.ok) cfg = await r.json();
    } catch {}
  }
  if (cfg) {
    release = {
      versionName: cfg.versionName,
      versionCode: cfg.versionCode,
      required: !!cfg.required,
      maintenance: !!cfg.maintenance,
      maintenanceMessage: cfg.maintenanceMessage || "",
      maintenanceUntil: cfg.maintenanceUntil || null,
    };
  }
  let firebase = "ok";
  try {
    await googleToken(env);
  } catch (e) {
    firebase = e.message;
  }
  return json({ release, firebase, github, topic: TOPIC });
}

// ---- maintenance -----------------------------------------------------------
//
// Edits app_release.json in the repo, the one file every copy reads (from
// Cloudflare, GitHub and jsDelivr alike). The commit redeploys Cloudflare, and
// the notify-release workflow then pushes "check now" to every device.

async function maintenance(request, env) {
  if (!env.GITHUB_TOKEN) {
    return json({ error: "أضف GITHUB_TOKEN في إعدادات Cloudflare أولاً." }, 503);
  }
  const body = await request.json().catch(() => ({}));
  const on = body.on === true;
  const message = String(body.message || "").trim().slice(0, 600);
  let until = null;
  if (on && body.until) {
    const t = new Date(String(body.until));
    if (isNaN(t.getTime())) return json({ error: "التاريخ غير صحيح." }, 400);
    if (t.getTime() <= Date.now()) return json({ error: "اختر موعداً في المستقبل، أو اختر «قريباً»." }, 400);
    until = t.toISOString();
  }
  if (on && !message) return json({ error: "اكتب رسالة الصيانة التي ستظهر للمستخدمين." }, 400);
  const notify = !on && body.notify === true;

  for (let attempt = 0; attempt < 3; attempt++) {
    const { cfg, sha } = await readReleaseFile(env);
    cfg.maintenance = on;
    if (on) {
      cfg.maintenanceMessage = message;
      if (until) cfg.maintenanceUntil = until;
      else delete cfg.maintenanceUntil;
    } else {
      delete cfg.maintenanceUntil;
    }
    const commitMessage = on
      ? "Maintenance on (admin panel)"
      : "Maintenance off (admin panel)" + (notify ? " [notify]" : "");
    const r = await github(env, `contents/${RELEASE_FILE}`, {
      method: "PUT",
      body: JSON.stringify({
        message: commitMessage,
        content: toB64(JSON.stringify(orderKeys(cfg), null, 2) + "\n"),
        sha,
        branch: "main",
      }),
    });
    if (r.ok) {
      const out = await r.json();
      return json({
        ok: true,
        maintenance: on,
        maintenanceMessage: cfg.maintenanceMessage || "",
        maintenanceUntil: cfg.maintenanceUntil || null,
        commit: out?.commit?.sha || null,
      });
    }
    // 409: the file changed between read and write; read it again.
    if (r.status !== 409) {
      const err = await r.json().catch(() => ({}));
      return json({ error: "رفض GitHub التعديل: " + (err.message || r.status) }, 502);
    }
  }
  return json({ error: "تعارض متكرر مع GitHub، حاول مرة أخرى." }, 409);
}

async function readReleaseFile(env) {
  const r = await github(env, `contents/${RELEASE_FILE}?ref=main`);
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error("تعذّر قراءة الملف من GitHub: " + (err.message || r.status));
  }
  const file = await r.json();
  return { cfg: JSON.parse(fromB64(file.content)), sha: file.sha };
}

function github(env, path, init = {}) {
  return fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "estra7ah-admin",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
}

// Keeps the maintenance fields at the top of the file, where people look.
function orderKeys(cfg) {
  const head = {};
  for (const k of ["maintenance", "maintenanceMessage", "maintenanceUntil"]) {
    if (k in cfg) head[k] = cfg[k];
  }
  return { ...head, ...cfg };
}

function toB64(text) {
  let s = "";
  for (const b of enc.encode(text)) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(b64) {
  return new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s+/g, "")), (c) => c.charCodeAt(0)));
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
