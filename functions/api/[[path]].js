// هيتوستوديو — واجهة برمجية داخلية (Cloudflare Pages Functions + D1)
// كل التوليد يحدث على حساب الشركة في Agnes؛ لا يصل أي مفتاح إلى المتصفح.

const AGNES_BASE = 'https://apihub.agnes-ai.com';
const MODEL = 'agnes-video-2.5-flash';
// حاجز التكلفة: الموديل المجاني الوحيد المسموح. أي موديل آخر مرفوض تمامًا.
const ALLOWED_MODELS = ['agnes-video-2.5-flash'];
// إن ظهر في أي رد أي مبلغ أكبر من صفر، نوقف الطلبات ونسجّل تحذيرًا.
const BILLING_KEYS = /^(cost|price|amount|charge|fee|billing|total_cost|unit_price|usd|total_price)$/i;
function billingAmount(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return 0;
  let total = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'number' && BILLING_KEYS.test(k) && v > 0) total += v;
    else if (typeof v === 'string' && BILLING_KEYS.test(k) && /^[0-9.]+$/.test(v) && Number(v) > 0) total += Number(v);
    else if (typeof v === 'object') total += billingAmount(v, depth + 1);
  }
  return total;
}
const SESSION_DAYS = 30;
const DAILY_LIMIT = 3;          // فيديوهات لكل حساب في اليوم
const MAX_PENDING_PER_USER = 2; // طلبات معلّقة لكل حساب
const MAX_QUEUE = 40;           // أقصى طول للطابور كله
const SUBMIT_GAP_MS = 62000;    // فاصل بين كل إرسال وآخر (حد Agnes: طلب/دقيقة)
const POLL_GAP_MS = 5000;       // فاصل قراءة حالة الطلب الجاري
const JOB_TIMEOUT_MS = 20 * 60 * 1000;
const CLAIM_STALE_MS = 10 * 60 * 1000; // مهلة العامل قبل اعتبار الطلب معلّقًا (طابور Agnes قد يمتلئ دقائق)

/* ---------- أدوات عامة ---------- */

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extra,
    },
  });

const now = () => Date.now();

function b64e(bytes) {
  let s = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s);
}
function b64d(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function randomToken(bytes = 24) {
  return b64e(crypto.getRandomValues(new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function newId() {
  // معرّف قصير قابل للقراءة
  return randomToken(9);
}

async function hashPassword(password, saltB64) {
  const enc = new TextEncoder();
  const salt = saltB64 ? b64d(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 25000, hash: 'SHA-256' },
    key,
    256
  );
  return `pbkdf2$25000$${b64e(salt)}$${b64e(new Uint8Array(bits))}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4) return false;
  const [, , saltB64] = parts;
  const candidate = await hashPassword(password, saltB64);
  // مقارنة ثابتة الزمن
  if (candidate.length !== stored.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i++) diff |= candidate.charCodeAt(i) ^ stored.charCodeAt(i);
  return diff === 0;
}

function parseCookies(request) {
  const out = {};
  const raw = request.headers.get('Cookie') || '';
  raw.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function sessionCookie(token, maxAgeSeconds) {
  return `hs_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function dayKey(d = new Date()) {
  // يوم بتوقيت القاهرة (UTC+2)
  const t = new Date(d.getTime() + 2 * 3600 * 1000);
  return t.toISOString().slice(0, 10);
}

/* ---------- قاعدة البيانات ---------- */

async function getUserBySession(db, request) {
  const token = parseCookies(request).hs_session;
  if (!token) return null;
  const row = await db
    .prepare(
      `SELECT u.id, u.name, u.email, u.daily_count, u.daily_date, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token = ?`
    )
    .bind(token)
    .first();
  if (!row) return null;
  if (Number(row.expires_at) < now()) {
    await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
    return null;
  }
  return row;
}

async function getMeta(db, key) {
  const row = await db.prepare('SELECT v FROM meta WHERE k = ?').bind(key).first();
  return row ? row.v : null;
}
async function setMeta(db, key, value) {
  await db
    .prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .bind(key, String(value))
    .run();
}

/* ---------- Agnes ---------- */

async function agnesCreate(env, job) {
  const body = {
    model: MODEL,
    prompt: job.prompt,
    seconds: String(job.seconds),
    mode: 'text',
    size: '720P',
    aspect_ratio: job.aspect,
  };
  if (!ALLOWED_MODELS.includes(MODEL)) {
    return { ok: false, error: 'model_not_allowed', blocked: true };
  }
  const res = await fetch(`${AGNES_BASE}/v1/videos`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.AGNES_API_KEY}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'HetoStudio/1.0 (+https://hetostudio.pages.dev)',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* رد غير JSON */ }
  if (!res.ok || !data) {
    return { ok: false, error: `http_${res.status}`, queueFull: /queue/i.test(text), raw: text.slice(0, 300) };
  }
  if (data.code) {
    return {
      ok: false,
      error: String(data.code),
      queueFull: /queue/i.test(String(data.code) + String(data.message || '')),
      raw: text.slice(0, 300),
    };
  }
  const charged = billingAmount(data);
  if (charged > 0) {
    await setMeta(env.DB, 'billing_alert', JSON.stringify({ at: now(), amount: charged, raw: text.slice(0, 300) })).catch(() => {});
    return { ok: false, error: 'billing_detected', blocked: true, raw: text.slice(0, 300) };
  }
  const payload = data.data || data;
  const videoId = payload.video_id || payload.id || null;
  if (!videoId) return { ok: false, error: 'no_video_id', raw: text.slice(0, 300) };
  return { ok: true, videoId, status: payload.status || 'queued' };
}

async function agnesPoll(env, videoId) {
  const url = `${AGNES_BASE}/agnesapi?video_id=${encodeURIComponent(videoId)}&model_name=${MODEL}`;
  const res = await fetch(url, {
    headers: {
      authorization: `Bearer ${env.AGNES_API_KEY}`,
      accept: 'application/json',
      'user-agent': 'HetoStudio/1.0 (+https://hetostudio.pages.dev)',
    },
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* */ }
  if (!res.ok || !data) return { status: 'unknown', error: `http_${res.status}`, raw: text.slice(0, 200) };
  const payload = data.data || data;
  return {
    status: String(payload.status || 'unknown'),
    url: payload.url || null,
    error: payload.error || null,
    progress: payload.progress,
  };
}

/* ---------- المحرّك: خطوة من الطابور ---------- */

async function tick(env) {
  // في وضع الوصلة، عامل GitHub Actions هو المسؤول عن الإرسال والمتابعة والتسجيل.
  // إيقاف المحرّك هنا يوفّر كتابات D1 في كل طلب.
  if (String(env.RELAY_MODE || '') === '1') return;
  const db = env.DB;
  const t = now();
  const lastTick = Number(await getMeta(db, 'last_tick')) || 0;
  if (t - lastTick < 2000) return;
  await setMeta(db, 'last_tick', t);

  // ٠) استعادة الطلبات المعلّقة: claimed لكن لم يُرسل خلال ٣ دقائق
  await db
    .prepare(
      "UPDATE jobs SET status='queued', started_at=NULL, next_try_at=? WHERE status='generating' AND (video_id IS NULL OR video_id='') AND started_at < ?"
    )
    .bind(t, t - CLAIM_STALE_MS)
    .run();

  // ١) متابعة الطلب الجاري
  const gen = await db
    .prepare("SELECT * FROM jobs WHERE status = 'generating' ORDER BY started_at LIMIT 1")
    .first();
  if (gen) {
    const lastPoll = Number(gen.last_poll) || 0;
    if (t - lastPoll >= POLL_GAP_MS) {
      await db.prepare('UPDATE jobs SET last_poll = ? WHERE id = ?').bind(t, gen.id).run();
      const r = await agnesPoll(env, gen.video_id);
      if (r.status === 'completed' && r.url) {
        await db
          .prepare("UPDATE jobs SET status='done', video_url=?, finished_at=?, error=NULL WHERE id=?")
          .bind(r.url, t, gen.id)
          .run();
      } else if (r.status === 'failed') {
        await db
          .prepare("UPDATE jobs SET status='failed', error=?, finished_at=? WHERE id=?")
          .bind(String(r.error || 'generation_failed').slice(0, 200), t, gen.id)
          .run();
      } else if (t - Number(gen.started_at || t) > JOB_TIMEOUT_MS) {
        await db
          .prepare("UPDATE jobs SET status='failed', error='timeout', finished_at=? WHERE id=?")
          .bind(t, gen.id)
          .run();
      }
    }
    return;
  }

  // ٢) إرسال الطلب التالي حسب حد المعدّل
  // في وضع الوصلة (GitHub Actions) لا نرسل من Cloudflare إطلاقًا: Agnes يحظر Workers بـ1015.
  if (String(env.RELAY_MODE || '') === '1') return;
  const lastSubmit = Number(await getMeta(db, 'last_submit')) || 0;
  if (t - lastSubmit < SUBMIT_GAP_MS) return;

  const next = await db
    .prepare(
      "SELECT * FROM jobs WHERE status='queued' AND (next_try_at IS NULL OR next_try_at <= ?) ORDER BY created_at LIMIT 1"
    )
    .bind(t)
    .first();
  if (!next) return;

  await setMeta(db, 'last_submit', t);
  const res = await agnesCreate(env, next);
  if (res.ok) {
    await db
      .prepare(
        "UPDATE jobs SET status='generating', video_id=?, started_at=?, last_poll=0, attempts=attempts+1, next_try_at=NULL WHERE id=?"
      )
      .bind(res.videoId, t, next.id)
      .run();
    return;
  }

  await setMeta(db, 'last_submit_err', JSON.stringify({ error: res.error || null, raw: res.raw || null, queueFull: !!res.queueFull })).catch(() => {});
  const attempts = Number(next.attempts || 0) + 1;
  const giveUp = attempts >= 6;
  const retryIn = res.queueFull ? 45000 : 20000;
  await db
    .prepare('UPDATE jobs SET attempts=?, next_try_at=?, status=?, error=? WHERE id=?')
    .bind(attempts, t + retryIn, giveUp ? 'failed' : 'queued', giveUp ? String(res.error || 'submit_failed') : null, next.id)
    .run();
}

/* ---------- المسارات ---------- */

async function handleSignup(request, env) {
  const db = env.DB;
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
  const name = String(body.name || '').trim().slice(0, 60);
  const email = String(body.email || '').trim().toLowerCase().slice(0, 160);
  const password = String(body.password || '');

  if (name.length < 2) return json({ error: 'name_invalid', message: 'الاسم قصير جدًا.' }, 400);
  if (!EMAIL_RE.test(email)) return json({ error: 'email_invalid', message: 'البريد الإلكتروني غير صحيح.' }, 400);
  if (password.length < 8) return json({ error: 'password_short', message: 'كلمة المرور يجب أن تكون ٨ أحرف على الأقل.' }, 400);

  const existing = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existing) return json({ error: 'email_taken', message: 'هذا البريد مسجّل بالفعل.' }, 409);

  const id = newId();
  const pw = await hashPassword(password);
  await db
    .prepare('INSERT INTO users (id, name, email, pw_hash, created_at, daily_count, daily_date) VALUES (?,?,?,?,?,0,?)')
    .bind(id, name, email, pw, now(), dayKey())
    .run();

  const token = randomToken();
  const expires = now() + SESSION_DAYS * 86400 * 1000;
  await db
    .prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?,?,?,?)')
    .bind(token, id, now(), expires)
    .run();

  return json(
    { user: { id, name, email }, dailyLimit: DAILY_LIMIT },
    200,
    { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) }
  );
}

async function handleLogin(request, env) {
  const db = env.DB;
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');

  const user = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  const generic = json({ error: 'credentials', message: 'البريد أو كلمة المرور غير صحيحة.' }, 401);
  if (!user) return generic;

  if (Number(user.locked_until || 0) > now()) {
    return json({ error: 'locked', message: 'محاولات كثيرة. جرّب بعد عشر دقائق.' }, 429);
  }

  const ok = await verifyPassword(password, user.pw_hash);
  if (!ok) {
    const fails = Number(user.fail_count || 0) + 1;
    const locked = fails >= 6 ? now() + 10 * 60 * 1000 : 0;
    await db
      .prepare('UPDATE users SET fail_count = ?, locked_until = ? WHERE id = ?')
      .bind(fails, locked, user.id)
      .run();
    return generic;
  }

  await db.prepare('UPDATE users SET fail_count = 0, locked_until = 0 WHERE id = ?').bind(user.id).run();

  const token = randomToken();
  const expires = now() + SESSION_DAYS * 86400 * 1000;
  await db
    .prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?,?,?,?)')
    .bind(token, user.id, now(), expires)
    .run();

  return json(
    { user: { id: user.id, name: user.name, email: user.email }, dailyLimit: DAILY_LIMIT },
    200,
    { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) }
  );
}

function publicJob(row, position) {
  return {
    id: row.id,
    prompt: row.prompt,
    seconds: row.seconds,
    aspect: row.aspect,
    status: row.status,
    url: row.video_url || null,
    error: row.error || null,
    createdAt: row.created_at,
    position: position || null,
  };
}

async function queuePosition(db, job) {
  if (job.status !== 'queued') return null;
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='queued' AND created_at < ?")
    .bind(job.created_at)
    .first();
  return Number(row.n) + 1;
}

/* تنبيه عامل التوليد على GitHub (repository_dispatch) */
async function wakeWorker(env) {
  if (!env.GH_TOKEN) return;
  try {
    await fetch('https://api.github.com/repos/hetohq/hetostudio/actions/workflows/render.yml/dispatches', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.GH_TOKEN}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'hetostudio-worker',
      },
      body: JSON.stringify({ ref: 'main' }),
    });
  } catch (e) {}
}

async function handleCreateJob(request, env, user, ctx) {
  const db = env.DB;
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }

  const prompt = String(body.prompt || '').trim();
  const seconds = Math.min(8, Math.max(4, parseInt(body.seconds, 10) || 5));
  const aspect = body.aspect === '9:16' ? '9:16' : '16:9';

  if (prompt.length < 10) return json({ error: 'prompt_short', message: 'اكتب وصفًا أطول قليلًا (١٠ أحرف على الأقل).' }, 400);
  if (prompt.length > 800) return json({ error: 'prompt_long', message: 'الوصف أطول من الحد (٨٠٠ حرف).' }, 400);

  // الحد اليومي
  const today = dayKey();
  let used = Number(user.daily_count || 0);
  if (user.daily_date !== today) {
    await db.prepare('UPDATE users SET daily_count = 0, daily_date = ? WHERE id = ?').bind(today, user.id).run();
    used = 0;
  }
  if (used >= DAILY_LIMIT) {
    return json(
      { error: 'daily_limit', message: `وصلت للحد اليومي: ${DAILY_LIMIT} فيديوهات لكل حساب. الحد يتجدّد بعد منتصف الليل بتوقيت القاهرة.` },
      429
    );
  }

  const pending = await db
    .prepare("SELECT COUNT(*) AS n FROM jobs WHERE user_id = ? AND status IN ('queued','generating')")
    .bind(user.id)
    .first();
  if (Number(pending.n) >= MAX_PENDING_PER_USER) {
    return json({ error: 'too_many_pending', message: 'عندك طلبات لم تنتهِ بعد. انتظر انتهاءها ثم أرسل طلبًا جديدًا.' }, 429);
  }

  const queueLen = await db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','generating')").first();
  if (Number(queueLen.n) >= MAX_QUEUE) {
    return json({ error: 'queue_full', message: 'الطابور ممتلئ الآن. جرّب بعد قليل.' }, 429);
  }

  const id = newId();
  await db
    .prepare('INSERT INTO jobs (id, user_id, prompt, seconds, aspect, status, created_at, attempts) VALUES (?,?,?,?,?,?,?,0)')
    .bind(id, user.id, prompt, seconds, aspect, 'queued', now())
    .run();
  await db
    .prepare('UPDATE users SET daily_count = daily_count + 1, daily_date = ? WHERE id = ?')
    .bind(today, user.id)
    .run();

  const job = await db.prepare('SELECT * FROM jobs WHERE id = ?').bind(id).first();
  ctx.waitUntil(tick(env).catch(() => {}));
  // تنبيه فوري لعامل GitHub Actions حتى لا نعتمد على الـcron وحده
  ctx.waitUntil(wakeWorker(env));
  return json({ job: publicJob(job, await queuePosition(db, job)), dailyLimit: DAILY_LIMIT, used: used + 1 });
}

async function handleGetJob(env, user, jobId, ctx) {
  const db = env.DB;
  const job = await db.prepare('SELECT * FROM jobs WHERE id = ? AND user_id = ?').bind(jobId, user.id).first();
  if (!job) return json({ error: 'not_found' }, 404);
  // قراءة الحالة مسار خفيف: لا محرّك، ولا استعلامات إلا عند الحاجة
  if (job.status === 'queued') {
    const pos = await queuePosition(db, job);
    const n = await db
      .prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','generating')")
      .first()
      .then((r) => Number(r.n));
    return json({ job: publicJob(job, pos), queueLength: n });
  }
  return json({ job: publicJob(job, 0), queueLength: 0 });
}

async function handleListJobs(env, user, ctx) {
  const db = env.DB;
  const rows = await db
    .prepare('SELECT * FROM jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT 8')
    .bind(user.id)
    .all();
  const list = [];
  for (const row of rows.results || []) {
    // حساب الترتيب يُطلب فقط للطلبات التي ما زالت في الطابور
    list.push(publicJob(row, row.status === 'queued' ? await queuePosition(db, row) : 0));
  }
  return json({ jobs: list, dailyLimit: DAILY_LIMIT });
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const url = new URL(request.url);
  const path = '/api/' + (params.path || []).join('/');
  const method = request.method.toUpperCase();

  try {
    // نقاط الوصلة الداخلية: يستدعيها عامل GitHub Actions فقط
    if (path.startsWith('/api/internal/')) {
      const key = request.headers.get('x-relay-key') || '';
      if (!env.RELAY_KEY || key !== env.RELAY_KEY) return json({ error: 'forbidden' }, 403);
      const db = env.DB;

      if (path === '/api/internal/claim' && method === 'POST') {
        const t = now();
        // استعادة أي طلب عُلِّق بلا مهمة (انقطاع عامل)
        await db
          .prepare(
            "UPDATE jobs SET status='queued', started_at=NULL, next_try_at=NULL WHERE status='generating' AND (video_id IS NULL OR video_id='') AND started_at < ?"
          )
          .bind(t - CLAIM_STALE_MS)
          .run();
        const job = await db
          .prepare(
            "SELECT * FROM jobs WHERE status='queued' AND (next_try_at IS NULL OR next_try_at <= ?) ORDER BY created_at LIMIT 1"
          )
          .bind(t)
          .first();
        if (!job) return json({ job: null });
        await db
          .prepare("UPDATE jobs SET status='generating', started_at=?, attempts=attempts+1, next_try_at=NULL WHERE id=?")
          .bind(t, job.id)
          .run();
        return json({ job: { id: job.id, prompt: job.prompt, seconds: job.seconds, aspect: job.aspect, videoId: job.video_id || null } });
      }

      if (path === '/api/internal/result' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
        const id = String(body.id || '');
        const status = String(body.status || '');
        if (!id || !['done', 'failed', 'queued'].includes(status)) return json({ error: 'bad_request' }, 400);
        const t = now();
        if (status === 'done') {
          await db
            .prepare("UPDATE jobs SET status='done', video_url=?, video_id=?, finished_at=?, error=NULL WHERE id=?")
            .bind(String(body.url || ''), body.videoId || null, t, id)
            .run();
        } else if (status === 'failed') {
          await db
            .prepare("UPDATE jobs SET status='failed', error=?, finished_at=? WHERE id=?")
            .bind(String(body.error || 'generation_failed').slice(0, 200), t, id)
            .run();
        } else {
          // إرجاع للطابور (فشل إرسال أو انتهاء وقت العامل)
          await db
            .prepare("UPDATE jobs SET status='queued', video_id=?, started_at=NULL, next_try_at=? WHERE id=?")
            .bind(body.videoId || null, t + 30000, id)
            .run();
        }
        return json({ ok: true });
      }

      return json({ error: 'not_found' }, 404);
    }

    if (path === '/api/health') {
      const alert = await getMeta(env.DB, 'billing_alert').catch(() => null);
      return json({ ok: true, time: now(), model: MODEL, billingAlert: alert ? JSON.parse(alert) : null });
    }

    if (path === '/api/auth/signup' && method === 'POST') return await handleSignup(request, env);
    if (path === '/api/auth/login' && method === 'POST') return await handleLogin(request, env);
    if (path === '/api/auth/logout' && method === 'POST') {
      const token = parseCookies(request).hs_session;
      if (token) await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
    }

    const user = await getUserBySession(env.DB, request);

    if (path === '/api/me') {
      if (!user) return json({ user: null });
      const used = user.daily_date === dayKey() ? Number(user.daily_count) : 0;
      return json({ user: { id: user.id, name: user.name, email: user.email }, dailyLimit: DAILY_LIMIT, used });
    }

    if (path === '/api/jobs' && method === 'POST') {
      if (!user) return json({ error: 'unauthorized', message: 'سجّل الدخول أولًا.' }, 401);
      return await handleCreateJob(request, env, user, context);
    }
    if (path === '/api/jobs' && method === 'GET') {
      if (!user) return json({ error: 'unauthorized' }, 401);
      return await handleListJobs(env, user, context);
    }
    if (path.startsWith('/api/jobs/') && method === 'GET') {
      if (!user) return json({ error: 'unauthorized' }, 401);
      return await handleGetJob(env, user, path.slice('/api/jobs/'.length), context);
    }

    return json({ error: 'not_found' }, 404);
  } catch (err) {
    return json({ error: 'server_error', message: 'حدث خطأ غير متوقع. حاول مرة أخرى.' }, 500);
  }
}
