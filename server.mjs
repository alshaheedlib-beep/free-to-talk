import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, UPLOAD_DIR, DATA_DIR, SYSTEM_ID, db, get, all, run, tx, getSettings, setSetting } from './lib/db.mjs';
import {
  now, int, num, sha256, randomToken, MIME, SEC_HEADERS, roundCoord, distanceM, boundingBox, validCoords, approxDistance,
  findBannedWord, cleanText, rateLimit, sendJson, parseCookies, cookie, readJson, clientIp,
} from './lib/util.mjs';
import { registerToken, notifyReply, notifyUsers, pushEnabled } from './lib/push.mjs';

const PORT = int(process.env.PORT, 3000);
const PUBLIC_DIR = path.join(ROOT, 'public');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
const HOUR = 3600_000, DAY = 24 * HOUR;
const KEEP_EXPIRED_DAYS = 30;          // hidden copy kept for serious reports, then purged
const MAX_POST = 280, MAX_REPLY = 200;
const UNLOCK_M = 150;          // how close you must get to open a locked message (posts sit on a ~100 m grid)
const PULSE_WINDOW = 15 * 60_000, PULSE_MIN = 5;
const TERMS_VERSION = 1;        // bump when the terms change → everyone is asked to accept again
const TRUSTED_AGE = 3 * DAY, TRUSTED_KARMA = 3;   // photos from accounts newer/lower than this wait for review
const BACKUP_DIR = path.join(DATA_DIR, '..', 'backups'), KEEP_BACKUPS = 14;
const FIREBASE_KEY_PATH = path.join(DATA_DIR, '..', 'firebase-key.json');
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://talk.alshaheed.ps').replace(/\/$/, '');

/* ---------- where people come from: ?ref=poster / share / web… (counts per day, nothing personal) ---------- */
const cleanRef = (r) => String(r || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
const isBot = (req) => /bot|crawl|spider|preview|facebookexternalhit|whatsapp|telegram|slack|discord|curl|wget|python|headless/i.test(req.headers['user-agent'] || '');
function refHit(ref, kind) {
  run(`INSERT INTO ref_hits(day, ref, kind, n) VALUES (?, ?, ?, 1) ON CONFLICT(day, ref, kind) DO UPDATE SET n = n + 1`, dayKey(now()), cleanRef(ref) || 'direct', kind);
}

/* ---------- share links: /m/<id>-<signature> — only links made from the app work, so nobody can walk through all messages ---------- */
function shareSecret() {
  let k = getSettings().shareSecret;
  if (!k) { k = crypto.randomBytes(24).toString('hex'); setSetting('shareSecret', k); }
  return k;
}
const shareSig = (id) => crypto.createHmac('sha256', shareSecret()).update(`m:${id}`).digest('base64url').slice(0, 10);
const shareUrl = (id) => `${PUBLIC_URL}/m/${id}-${shareSig(id)}`;

/* ---------- recent errors, shown in the dashboard ---------- */
const recentErrors = [];
const origError = console.error.bind(console);
console.error = (...a) => {
  origError(...a);
  recentErrors.unshift({ t: Date.now(), msg: a.map((x) => (x instanceof Error ? x.stack || x.message : String(x))).join(' ').slice(0, 600) });
  recentErrors.length = Math.min(recentErrors.length, 50);
};
const STARTED = Date.now();   // "N people around you now" — only shown from 5 people up

export const CATEGORIES = {
  ask: 'سؤال', alert: 'تنبيه', lost: 'مفقودات', offer: 'عرض', chat: 'دردشة',
};
export const TEST_SPOTS = [
  { id: 'ppu', name: 'جامعة البوليتكنك', lat: 31.5336, lng: 35.0972 },
  { id: 'center', name: 'وسط الخليل', lat: 31.5297, lng: 35.0998 },
  { id: 'old', name: 'البلدة القديمة', lat: 31.5247, lng: 35.1107 },
];

/* ---------- pulse: how many people opened طيف around here lately ---------- */
// Kept only in memory, on the ~100 m grid, for 15 minutes — never stored, never shown per person.
const presence = new Map();   // user id → { lat, lng, t }
function pulse(me, lat, lng, km) {
  const t = now();
  presence.set(me.id, { lat: roundCoord(lat), lng: roundCoord(lng), t });
  let n = 0;
  for (const v of presence.values()) if (t - v.t < PULSE_WINDOW && distanceM(lat, lng, v.lat, v.lng) <= km * 1000) n++;
  return n >= PULSE_MIN ? n : 0;
}
setInterval(() => { const t = now(); for (const [k, v] of presence) if (t - v.t > Math.max(PULSE_WINDOW, ASK_WINDOW)) presence.delete(k); }, 5 * 60_000).unref();

/* ---------- shops ---------- */
function businessOf(userId) {
  const b = get('SELECT * FROM businesses WHERE user_id = ?', userId);
  return b && b.plan_until > now() ? b : null;
}
const bizCache = new Map();
function bizView(id) {
  if (!id) return null;
  let b = bizCache.get(id);
  if (!b || b.t < now() - 60_000) { b = { t: now(), row: get('SELECT * FROM businesses WHERE id = ?', id) }; bizCache.set(id, b); }
  const r = b.row;
  return r && r.plan_until > now() ? { name: r.name, phone: r.phone, whatsapp: r.whatsapp } : null;
}

/* ---------- daily activity (for the dashboard's charts) ---------- */
const dayKey = (t = now()) => new Date(t + 2 * HOUR).toISOString().slice(0, 10);   // Palestine time (UTC+2)
const seenToday = new Set();
function markActive(userId) {
  const k = `${dayKey()}:${userId}`;
  if (seenToday.has(k)) return;
  if (seenToday.size > 50_000) seenToday.clear();
  seenToday.add(k);
  run('INSERT OR IGNORE INTO daily_active(day, user_id) VALUES (?, ?)', dayKey(), userId);
}

/* ---------- alerts to the owner's phone (linked from the dashboard) ---------- */
let lastAdminPing = 0, pendingAdminNews = 0;
function notifyAdmin(what) {
  const adminId = int(getSettings().adminUserId, 0);
  if (!adminId) return;
  pendingAdminNews++;
  if (now() - lastAdminPing < 5 * 60_000) return;     // at most one ping every 5 minutes
  lastAdminPing = now();
  const n = pendingAdminNews; pendingAdminNews = 0;
  notifyUsers([adminId], { title: '🛡️ لوحة طيف', body: n > 1 ? `في ${n} أشياء جديدة بانتظار مراجعتك` : what, url: '/admin' });
}

/* ---------- "ask the place": a question that pings people nearby ---------- */
const ASK_RADIUS_M = 500, ASK_WINDOW = 30 * 60_000;
const askReceived = new Map();   // user → [times] — nobody gets more than 3 a day
function alertNearby(post, me, lat, lng) {
  const t = now();
  const ids = [];
  for (const [uid, v] of presence) {
    if (uid === me.id || t - v.t > ASK_WINDOW || distanceM(lat, lng, v.lat, v.lng) > ASK_RADIUS_M) continue;
    const u = get('SELECT ask_alerts, banned, (SELECT COUNT(*) FROM push_tokens t WHERE t.user_id = users.id) AS phones FROM users WHERE id = ?', uid);
    if (!u || u.banned || !u.ask_alerts || !u.phones) continue;   // only people who can actually get a notification
    if (get('SELECT 1 AS x FROM blocks WHERE blocker = ? AND blocked = ?', uid, me.id)) continue;
    const got = (askReceived.get(uid) || []).filter((x) => t - x < DAY);
    if (got.length >= 3) continue;
    got.push(t); askReceived.set(uid, got); ids.push(uid);
    if (ids.length >= 200) break;
  }
  const body = post.text.length > 90 ? `${post.text.slice(0, 90)}…` : post.text;
  notifyUsers(ids, { title: '❓ حدا حواليك بيسأل', body, url: `/?post=${post.id}` });
  return ids.length;
}

const TTL_STEPS = [1, 3, 6, 12, 24, 48, 72, 168];
function ttlChoices(S, biz) {
  const max = biz ? Math.min(168, Math.max(24, biz.max_hours)) : Math.min(72, Math.max(1, int(S.postTtlHours, 24)));
  const list = TTL_STEPS.filter((h) => h < max);
  return [...list, max];
}

/* ---------- identity: an anonymous device cookie, no name, no phone ---------- */
const COOKIE = 'ftt';
// The phone apps send a one-way hash of the device id (it never leaves the phone in clear),
// so a banned person stays banned even after deleting and reinstalling the app.
function deviceHash(req) {
  const d = String(req.headers['x-hon-device'] || '');
  return /^[a-f0-9]{64}$/.test(d) ? sha256(`hon-device:${d}`) : null;
}
/** Who is asking, without creating anyone (for images). */
function userFromCookie(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token || token.length < 30) return null;
  const th = sha256(token);
  return get('SELECT * FROM users WHERE token_hash = ?', th) || get('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?', th);
}
function currentUser(req, res) {
  const token = parseCookies(req)[COOKIE];
  const t = now();
  const dh = deviceHash(req);
  let u = null;
  if (token && token.length >= 30) {
    const th = sha256(token);
    u = get('SELECT * FROM users WHERE token_hash = ?', th)
      || get('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?', th);
  }
  if (!u) {
    const fresh = randomToken();
    const ref = cleanRef(parseCookies(req).ftt_ref) || (/HonApp/.test(req.headers['user-agent'] || '') ? 'app' : 'direct');
    const r = run('INSERT INTO users(token_hash, created_at, last_seen, ref) VALUES (?, ?, ?, ?)', sha256(fresh), t, t, ref);
    refHit(ref, 'signup');
    res.setHeader('Set-Cookie', cookie(COOKIE, fresh, { maxAge: 400 * 86400, secure: isHttps(req) }));
    u = get('SELECT * FROM users WHERE id = ?', Number(r.lastInsertRowid));
  } else if (t - u.last_seen > HOUR) run('UPDATE users SET last_seen = ? WHERE id = ?', t, u.id);
  if (dh && u.device_hash !== dh) { run('UPDATE users SET device_hash = ? WHERE id = ?', dh, u.id); u.device_hash = dh; }
  if (!u.banned && u.device_hash && get('SELECT 1 AS x FROM banned_devices WHERE device_hash = ?', u.device_hash)) {
    run('UPDATE users SET banned = 1 WHERE id = ?', u.id); u.banned = 1;
  }
  return u;
}
/* ---------- personal code: get your account back on another phone ---------- */
// 12 characters from an alphabet without look-alikes (no 0/O, 1/I/L) ≈ 59 bits — and guesses are rate-limited.
const CODE_ABC = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
function newCode() {
  const bytes = crypto.randomBytes(12);
  const raw = [...bytes].map((b) => CODE_ABC[b % CODE_ABC.length]).join('');
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const codeHash = (c) => sha256(`hon-code:${normCode(c)}`);

const isHttps = (req) => String(req.headers['x-forwarded-proto'] || '').startsWith('https');

/* ---------- admin session ---------- */
const adminSessions = new Map();   // token → { exp, role: 'owner' | 'mod', who, modId }
function adminSession(req) {
  const tok = parseCookies(req).ftt_admin;
  const s2 = tok && adminSessions.get(tok);
  if (!s2 || s2.exp < now()) return null;
  if (s2.role === 'mod' && !get('SELECT 1 AS x FROM moderators WHERE id = ? AND active = 1', s2.modId)) { adminSessions.delete(tok); return null; }
  return s2;
}
const isAdmin = (req) => !!adminSession(req);
function audit(who, action, target = '') {
  run('INSERT INTO audit_log(at, who, action, target) VALUES (?, ?, ?, ?)', now(), who, action, target);
}
// what each dashboard action means, for the log
const AUDIT_NAMES = [
  [/^\/api\/admin\/image\/(\d+)\/approve$/, 'سمح بصورة', 'رسالة #$1'], [/^\/api\/admin\/image\/(\d+)\/reject$/, 'حذف صورة', 'رسالة #$1'],
  [/^\/api\/admin\/(post|reply)\/(\d+)\/restore$/, 'رجّع', '$1 #$2'], [/^\/api\/admin\/(post|reply)\/(\d+)\/hide$/, 'أخفى', '$1 #$2'],
  [/^\/api\/admin\/(post|reply)\/(\d+)\/remove$/, 'حذف نهائي', '$1 #$2'], [/^\/api\/admin\/(post|reply)\/(\d+)\/ban$/, 'أوقف كاتب', '$1 #$2'],
  [/^\/api\/admin\/(post|reply)\/(\d+)\/unban$/, 'ألغى إيقاف كاتب', '$1 #$2'],
  [/^\/api\/admin\/user\/(\d+)\/ban$/, 'أوقف جهاز', 'جهاز #$1'], [/^\/api\/admin\/user\/(\d+)\/unban$/, 'ألغى إيقاف جهاز', 'جهاز #$1'],
  [/^\/api\/admin\/post\/(\d+)\/extend$/, 'مدّد رسالة', 'رسالة #$1'], [/^\/api\/admin\/settings$/, 'غيّر الإعدادات', ''],
  [/^\/api\/admin\/announce$/, 'نشر إعلان', ''], [/^\/api\/admin\/schedule\/(\d+)\/cancel$/, 'ألغى إعلان مجدول', '#$1'],
  [/^\/api\/admin\/businesses$/, 'أضاف أو عدّل محل', ''],
  [/^\/api\/admin\/business\/(\d+)\/renew$/, 'جدّد اشتراك محل', 'محل #$1'], [/^\/api\/admin\/business\/(\d+)\/stop$/, 'أوقف اشتراك محل', 'محل #$1'],
  [/^\/api\/admin\/business\/(\d+)\/delete$/, 'حذف محل', 'محل #$1'], [/^\/api\/admin\/password$/, 'غيّر كلمة سر اللوحة', ''],
  [/^\/api\/admin\/firebase-key$/, 'رفع مفتاح الإشعارات', ''], [/^\/api\/admin\/backup$/, 'عمل نسخة احتياطية', ''],
  [/^\/api\/admin\/link-phone$/, 'ربط أو فصل جوال التنبيهات', ''], [/^\/api\/admin\/mods$/, 'أضاف مشرف', ''],
  [/^\/api\/admin\/mod\/(\d+)\/(disable|enable|delete|password)$/, 'عدّل مشرف ($2)', 'مشرف #$1'],
];
const KIND_AR = { post: 'رسالة', reply: 'رد' };
// helper moderators may only review reports and photos
const MOD_ALLOWED = [/^GET \/api\/admin\/(overview|me)$/, /^POST \/api\/admin\/image\/\d+\/(approve|reject)$/,
  /^POST \/api\/admin\/(post|reply)\/\d+\/(restore|hide|remove)$/, /^GET \/api\/admin\/post\/\d+\/replies$/, /^POST \/api\/admin\/logout$/];

/* ---------- helpers ---------- */
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === (req.headers['x-forwarded-host'] || req.headers.host); } catch { return false; }
}
const fail = (res, status, error) => sendJson(res, status, { error });
const minutesAgo = (ts) => Math.max(0, Math.round((now() - ts) / 60000));

function saveImage(dataUrl) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return { error: 'صيغة الصورة غير مدعومة' };
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 1_600_000) return { error: 'الصورة كبيرة، جرّب صورة أصغر' };
  const sig = buf.subarray(0, 12).toString('hex');
  const ok = (m[1] === 'jpeg' && sig.startsWith('ffd8ff')) || (m[1] === 'png' && sig.startsWith('89504e47'))
    || (m[1] === 'webp' && buf.subarray(8, 12).toString() === 'WEBP');
  if (!ok) return { error: 'الملف ليس صورة' };
  const name = `${crypto.randomBytes(12).toString('hex')}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return { name };
}
function deleteImage(name) {
  if (name && /^[a-f0-9]{24}\.(jpg|png|webp)$/.test(name)) fs.rm(path.join(UPLOAD_DIR, name), { force: true }, () => {});
}

function recomputeKarma(userId) {
  const r = get(`SELECT COALESCE(SUM(up - down), 0) AS k FROM posts WHERE user_id = ? AND status != 'removed'`, userId);
  run('UPDATE users SET karma = ? WHERE id = ?', r.k, userId);
}

/** Can this person read the message? Locked ones open only after you've been within UNLOCK_M of the spot. */
function canRead(p, me) {
  return !p.locked || p.user_id === me.id || !!get('SELECT 1 AS x FROM unlocks WHERE post_id = ? AND user_id = ?', p.id, me.id);
}
/** If you're standing at a locked message right now, it opens for you (and stays open). Returns true if it just opened. */
function tryUnlock(p, me, lat, lng) {
  if (!p.locked || p.user_id === me.id || p.opened || !validCoords(lat, lng)) return false;
  if (distanceM(lat, lng, p.lat, p.lng) > UNLOCK_M) return false;
  run('INSERT OR IGNORE INTO unlocks(post_id, user_id, created_at) VALUES (?, ?, ?)', p.id, me.id, now());
  p.opened = 1; p.opens = (p.opens || 0) + 1;
  return true;
}

function postView(p, me, lat, lng, justOpened = false) {
  const dist = validCoords(lat, lng) ? distanceM(lat, lng, p.lat, p.lng) : null;
  const sealed = !!p.locked && p.user_id !== me.id && !p.opened;
  return {
    id: p.id, cat: p.cat,
    text: sealed ? '' : p.text,
    // a photo waiting for review is shown only to its writer
    image: !sealed && p.image && (p.image_state === 'ok' || p.user_id === me.id) ? `/u/${p.image}` : null,
    imageHeld: !sealed && !!p.image && p.image_state !== 'ok',
    locked: !!p.locked, sealed, justOpened, opens: p.opens || 0,
    official: !!p.official, biz: p.official ? null : bizView(p.biz_id),
    at: p.biz_id || p.official ? { lat: p.lat, lng: p.lng } : undefined,
    // a sealed message shows only roughly where it is, so people can walk there
    spot: sealed ? { lat: p.lat, lng: p.lng } : undefined,
    score: p.up - p.down,
    myVote: p.my_vote || 0,
    replies: p.reply_count || 0,
    mine: p.user_id === me.id,
    ago: minutesAgo(p.created_at),
    left: Math.max(0, Math.round((p.expires_at - now()) / 60000)),
    life: Math.max(1, Math.round((p.expires_at - p.created_at) / 60000)),
    dist: dist == null ? null : Math.round(dist),
    // rough direction from you (one of 8: 0 = north, 2 = east…) for the radar — never more precise than that
    dir: dist == null || dist < 60 ? null : (() => {
      const r = Math.PI / 180, y = Math.sin((p.lng - lng) * r) * Math.cos(p.lat * r);
      const x = Math.cos(lat * r) * Math.sin(p.lat * r) - Math.sin(lat * r) * Math.cos(p.lat * r) * Math.cos((p.lng - lng) * r);
      return Math.round(((Math.atan2(y, x) / r + 360) % 360) / 45) % 8;
    })(),
    distText: dist == null ? '' : approxDistance(dist),
    ...extrasView(p, me, sealed),
  };
}
/* reactions, poll and "saved" for one message */
export const REACTIONS = ['😂', '❤️', '😮', '😢', '🔥'];
function extrasView(p, me, sealed) {
  const out = { reactions: {}, myReaction: null, saved: false, poll: null };
  if (sealed) return out;
  for (const r of all('SELECT emoji, COUNT(*) AS n FROM reactions WHERE post_id = ? GROUP BY emoji', p.id)) out.reactions[r.emoji] = r.n;
  out.myReaction = get('SELECT emoji FROM reactions WHERE post_id = ? AND user_id = ?', p.id, me.id)?.emoji || null;
  out.saved = !!get('SELECT 1 AS x FROM saved WHERE post_id = ? AND user_id = ?', p.id, me.id);
  if (p.poll) {
    let options = []; try { options = JSON.parse(p.poll); } catch {}
    const counts = options.map(() => 0);
    for (const r of all('SELECT choice, COUNT(*) AS n FROM poll_votes WHERE post_id = ? GROUP BY choice', p.id)) if (r.choice in counts) counts[r.choice] = r.n;
    const mine = get('SELECT choice FROM poll_votes WHERE post_id = ? AND user_id = ?', p.id, me.id);
    out.poll = { options, counts, total: counts.reduce((a, b) => a + b, 0), myChoice: mine ? mine.choice : null };
  }
  return out;
}

/* ---------- API ---------- */
async function api(req, res, url, me) {
  const p = url.pathname;
  const S = getSettings();
  const method = req.method;

  if (method === 'GET' && p === '/api/me') {
    const posts = get(`SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND expires_at > ? AND status = 'live'`, me.id, now()).n;
    return sendJson(res, 200, {
      karma: me.karma, livePosts: posts, banned: !!me.banned, hasCode: !!me.code_hash,
      termsAccepted: me.terms_version >= TERMS_VERSION, termsVersion: TERMS_VERSION,
      categories: CATEGORIES, testMode: S.testMode === '1', testSpots: S.testMode === '1' ? TEST_SPOTS : [],
      push: pushEnabled(), askAlerts: !!me.ask_alerts,
      business: (() => { const b = businessOf(me.id); return b ? { name: b.name, until: b.plan_until } : null; })(),
      ttlHours: int(S.postTtlHours, 24), ttlChoices: ttlChoices(S, businessOf(me.id)), maxPost: MAX_POST, maxReply: MAX_REPLY,
    });
  }

  if (method === 'GET' && p === '/api/feed') {
    const lat = num(url.searchParams.get('lat')), lng = num(url.searchParams.get('lng'));
    if (!validCoords(lat, lng)) return fail(res, 400, 'الموقع غير معروف');
    const km = Math.min(10, Math.max(0.5, num(url.searchParams.get('r'), 2)));
    const cat = url.searchParams.get('cat');
    const sort = url.searchParams.get('sort');
    const b = boundingBox(lat, lng, km);
    const rows = all(`
      SELECT p.*, v.v AS my_vote,
        (SELECT COUNT(*) FROM replies r WHERE r.post_id = p.id AND r.status = 'live'
           AND r.user_id NOT IN (SELECT blocked FROM blocks WHERE blocker = ?)) AS reply_count,
        (SELECT 1 FROM unlocks u WHERE u.post_id = p.id AND u.user_id = ?) AS opened,
        (SELECT COUNT(*) FROM unlocks u WHERE u.post_id = p.id) AS opens
      FROM posts p
      LEFT JOIN votes v ON v.post_id = p.id AND v.user_id = ?
      WHERE p.status = 'live' AND p.expires_at > ?
        AND p.lat BETWEEN ? AND ? AND p.lng BETWEEN ? AND ?
        AND p.user_id NOT IN (SELECT blocked FROM blocks WHERE blocker = ?) AND p.official = 0
        ${cat === 'locked' ? 'AND p.locked = 1' : cat && CATEGORIES[cat] ? 'AND p.cat = ?' : ''}
      ORDER BY p.created_at DESC LIMIT 300`,
      me.id, me.id, me.id, now(), b.minLat, b.maxLat, b.minLng, b.maxLng, me.id, ...(cat && CATEGORIES[cat] ? [cat] : []));
    let posts = rows.map((r) => postView(r, me, lat, lng, tryUnlock(r, me, lat, lng))).filter((x) => x.dist <= km * 1000 + 100);
    if (sort === 'near') posts.sort((a, b2) => a.dist - b2.dist);
    else if (sort === 'top') posts.sort((a, b2) => (b2.score + b2.replies) - (a.score + a.replies));
    posts = posts.slice(0, 150);
    // official announcements from طيف: pinned on top for everyone inside their reach (0 = everywhere)
    if (!cat) {
      const off = all(`SELECT p.*, 0 AS reply_count FROM posts p WHERE p.official = 1 AND p.status = 'live' AND p.expires_at > ? ORDER BY p.created_at DESC LIMIT 20`, now())
        .filter((r) => !r.reach_km || distanceM(lat, lng, r.lat, r.lng) <= r.reach_km * 1000)
        .map((r) => ({ ...postView(r, me, lat, lng), distText: r.reach_km ? '' : 'لكل المناطق' }));
      posts = [...off, ...posts];
    }
    markActive(me.id);
    // a gentle "is anyone around?" hint without revealing anyone's position
    const wider = posts.length ? 0 : (() => {
      const w = boundingBox(lat, lng, 10);
      return get(`SELECT COUNT(*) AS n FROM posts WHERE status='live' AND expires_at > ? AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`,
        now(), w.minLat, w.maxLat, w.minLng, w.maxLng).n;
    })();
    return sendJson(res, 200, { posts, radiusKm: km, widerCount: wider, pulse: pulse(me, lat, lng, km) });
  }

  if (method === 'GET' && p === '/api/saved') {
    const lat = num(url.searchParams.get('lat')), lng = num(url.searchParams.get('lng'));
    const rows = all(`SELECT p.*, v.v AS my_vote, (SELECT COUNT(*) FROM replies r WHERE r.post_id = p.id AND r.status = 'live') AS reply_count,
        (SELECT 1 FROM unlocks u WHERE u.post_id = p.id AND u.user_id = ?) AS opened, (SELECT COUNT(*) FROM unlocks u WHERE u.post_id = p.id) AS opens
      FROM saved s JOIN posts p ON p.id = s.post_id LEFT JOIN votes v ON v.post_id = p.id AND v.user_id = ?
      WHERE s.user_id = ? AND p.status = 'live' AND p.expires_at > ? ORDER BY s.created_at DESC LIMIT 100`, me.id, me.id, me.id, now());
    return sendJson(res, 200, { posts: rows.map((r) => postView(r, me, lat, lng)) });
  }

  if (method === 'POST' && p === '/api/posts') {
    if (me.banned) return fail(res, 403, 'حسابك موقوف من النشر');
    if (me.terms_version < TERMS_VERSION) return fail(res, 428, 'لازم توافق على شروط الاستخدام قبل ما تنشر');
    const body = await readJson(req, 2_500_000);
    const text = cleanText(body.text, MAX_POST);
    const cat = CATEGORIES[body.cat] ? body.cat : 'chat';
    const lat = num(body.lat), lng = num(body.lng);
    if (text.length < 2) return fail(res, 400, 'اكتب شي قبل ما تبث');
    if (!validCoords(lat, lng)) return fail(res, 400, 'ما قدرنا نعرف موقعك');
    const bad = findBannedWord(text, S.bannedWords);
    if (bad) return fail(res, 422, 'الرسالة فيها كلام ممنوع. عدّلها وجرّب مرة ثانية');
    const perHour = me.karma <= -10 ? 1 : int(S.postsPerHour, 5);
    const window = me.karma <= -10 ? DAY : HOUR;
    if (!rateLimit(`post:${me.id}`, perHour, window) || !rateLimit(`postip:${clientIp(req)}`, perHour * 4, window))
      return fail(res, 429, me.karma <= -10 ? 'بسبب التقييمات السلبية، مسموح رسالة وحدة باليوم' : 'وصلت الحد المسموح، استنّى شوي وجرّب');
    // a quick poll: 2–4 short options
    let poll = null;
    if (Array.isArray(body.poll) && body.poll.length) {
      const opts = body.poll.map((o) => cleanText(o, 40)).filter((o) => o.length >= 1).slice(0, 4);
      if (opts.length < 2) return fail(res, 400, 'التصويت بدو خيارين على الأقل');
      if (new Set(opts).size !== opts.length) return fail(res, 400, 'في خيارين متشابهين بالتصويت');
      if (opts.some((o) => findBannedWord(o, S.bannedWords))) return fail(res, 422, 'التصويت فيه كلام ممنوع');
      poll = JSON.stringify(opts);
    }
    let image = null;
    if (body.image) {
      const r = saveImage(body.image);
      if (r.error) return fail(res, 400, r.error);
      image = r.name;
    }
    const t = now();
    // The writer picks how long the message stays (1h … the admin's maximum, 24h by default).
    const biz = businessOf(me.id);
    const choices = ttlChoices(S, biz);
    const ttl = (choices.includes(int(body.ttlHours)) ? int(body.ttlHours) : Math.min(24, choices[choices.length - 1])) * HOUR;
    const mode = S.imageReview || 'new';
    const trusted = t - me.created_at >= TRUSTED_AGE && me.karma >= TRUSTED_KARMA;
    const imageState = !image || mode === 'off' || (mode === 'new' && trusted) ? 'ok' : 'pending';
    const r = run(`INSERT INTO posts(user_id, cat, text, image, lat, lng, created_at, expires_at, locked, image_state, biz_id, poll) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      me.id, cat, text, image, roundCoord(lat), roundCoord(lng), t, t + ttl, body.locked ? 1 : 0, imageState, biz ? biz.id : null, poll);
    const row = get('SELECT * FROM posts WHERE id = ?', Number(r.lastInsertRowid));
    if (imageState === 'pending') notifyAdmin('📷 صورة جديدة بانتظار موافقتك');
    // "ask the place": a question can ping people nearby — once every 2 hours per person
    let alerted = 0;
    if (body.alertNearby && cat === 'ask' && !body.locked && rateLimit(`ask:${me.id}`, 1, 2 * HOUR)) alerted = alertNearby(row, me, lat, lng);
    return sendJson(res, 201, { post: postView(row, me, lat, lng), alerted });
  }

  let m;
  if ((m = /^\/api\/posts\/(\d+)(\/[a-z]+)?$/.exec(p))) {
    const id = int(m[1]); const action = m[2] || '';
    const post = get('SELECT * FROM posts WHERE id = ?', id);
    const visible = post && post.status === 'live' && post.expires_at > now();
    if (!visible) return fail(res, 404, 'الرسالة اختفت');

    if (method === 'GET' && !action) {
      const row = get(`SELECT p.*, v.v AS my_vote, (SELECT COUNT(*) FROM replies r WHERE r.post_id = p.id AND r.status = 'live') AS reply_count,
        (SELECT 1 FROM unlocks u WHERE u.post_id = p.id AND u.user_id = ?) AS opened, (SELECT COUNT(*) FROM unlocks u WHERE u.post_id = p.id) AS opens
        FROM posts p LEFT JOIN votes v ON v.post_id = p.id AND v.user_id = ? WHERE p.id = ?`, me.id, me.id, id);
      const la = num(url.searchParams.get('lat')), ln = num(url.searchParams.get('lng'));
      return sendJson(res, 200, { post: postView(row, me, la, ln, tryUnlock(row, me, la, ln)) });
    }

    if (method === 'GET' && action === '/link') return sendJson(res, 200, { url: shareUrl(id) });

    if (method === 'DELETE' && !action) {
      if (post.user_id !== me.id) return fail(res, 403, 'مش رسالتك');
      run(`UPDATE posts SET status = 'removed' WHERE id = ?`, id);
      deleteImage(post.image); run('UPDATE posts SET image = NULL WHERE id = ?', id);
      recomputeKarma(me.id);
      return sendJson(res, 200, { ok: true });
    }

    if (post.official && (action === '/vote' || (action === '/replies' && method === 'POST'))) return fail(res, 400, 'هاي رسالة رسمية من طيف');
    if ((action === '/replies' || action === '/vote') && !canRead(post, me))
      return fail(res, 403, 'هاي رسالة مقفولة 🔒 امشي لمكانها لتنفتح');

    if (method === 'GET' && action === '/replies') {
      const rows = all(`SELECT * FROM replies WHERE post_id = ? AND status = 'live'
          AND user_id NOT IN (SELECT blocked FROM blocks WHERE blocker = ?) ORDER BY created_at ASC LIMIT 200`, id, me.id);
      // Inside a thread people get a stable nickname (صاحب الرسالة / مجهول ١ / مجهول ٢ …) — never across threads.
      const order = new Map(); let n = 0;
      const nick = (uid) => {
        if (uid === post.user_id) return 'صاحب الرسالة';
        if (!order.has(uid)) order.set(uid, ++n);
        return `مجهول ${order.get(uid).toLocaleString('ar-EG')}`;
      };
      return sendJson(res, 200, {
        replies: rows.map((r) => ({ id: r.id, text: r.text, ago: minutesAgo(r.created_at), mine: r.user_id === me.id, who: nick(r.user_id), op: r.user_id === post.user_id })),
      });
    }

    if (method === 'POST' && action === '/replies') {
      if (me.banned) return fail(res, 403, 'حسابك موقوف من النشر');
      if (me.terms_version < TERMS_VERSION) return fail(res, 428, 'لازم توافق على شروط الاستخدام قبل ما ترد');
      const body = await readJson(req, 10_000);
      const text = cleanText(body.text, MAX_REPLY);
      if (text.length < 1) return fail(res, 400, 'اكتب ردّك');
      if (findBannedWord(text, S.bannedWords)) return fail(res, 422, 'الرد فيه كلام ممنوع');
      if (!rateLimit(`reply:${me.id}`, int(S.repliesPerHour, 30), HOUR)) return fail(res, 429, 'ردود كثيرة، استنّى شوي');
      run('INSERT INTO replies(post_id, user_id, text, created_at) VALUES (?, ?, ?, ?)', id, me.id, text, now());
      notifyReply(post, me.id, text);
      return sendJson(res, 201, { ok: true });
    }

    if (method === 'POST' && action === '/vote') {
      const body = await readJson(req, 1000);
      const v = [1, -1, 0].includes(body.v) ? body.v : 0;
      if (post.user_id === me.id) return fail(res, 400, 'ما بتقدر تقيّم رسالتك');
      tx(() => {
        if (v === 0) run('DELETE FROM votes WHERE post_id = ? AND user_id = ?', id, me.id);
        else run('INSERT INTO votes(post_id, user_id, v) VALUES (?, ?, ?) ON CONFLICT(post_id, user_id) DO UPDATE SET v = excluded.v', id, me.id, v);
        const c = get('SELECT COALESCE(SUM(v = 1), 0) AS up, COALESCE(SUM(v = -1), 0) AS down FROM votes WHERE post_id = ?', id);
        run('UPDATE posts SET up = ?, down = ? WHERE id = ?', c.up, c.down, id);
        if (c.down - c.up >= int(S.downvotesToHide, 5)) run(`UPDATE posts SET status = 'hidden' WHERE id = ?`, id);
      });
      recomputeKarma(post.user_id);
      const fresh = get('SELECT up, down, status FROM posts WHERE id = ?', id);
      return sendJson(res, 200, { score: fresh.up - fresh.down, myVote: v, hidden: fresh.status !== 'live' });
    }

    if (method === 'POST' && action === '/report') {
      const body = await readJson(req, 2000);
      return report(res, 'post', id, me, body.reason, S);
    }

    if (method === 'POST' && ['/react', '/poll', '/save'].includes(action)) {
      if (!canRead(post, me)) return fail(res, 403, 'هاي رسالة مقفولة 🔒 امشي لمكانها لتنفتح');
      const body = await readJson(req, 1000);
      if (action === '/react') {
        if (!rateLimit(`react:${me.id}`, 120, HOUR)) return fail(res, 429, 'شوي شوي 🙂');
        if (body.emoji && !REACTIONS.includes(body.emoji)) return fail(res, 400, 'تفاعل غير معروف');
        if (body.emoji) run('INSERT INTO reactions(post_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(post_id, user_id) DO UPDATE SET emoji = excluded.emoji', id, me.id, body.emoji, now());
        else run('DELETE FROM reactions WHERE post_id = ? AND user_id = ?', id, me.id);
      }
      if (action === '/poll') {
        let n = 0; try { n = JSON.parse(post.poll || '[]').length; } catch {}
        const c = int(body.choice, -1);
        if (!n || c < 0 || c >= n) return fail(res, 400, 'خيار غير صالح');
        if (get('SELECT 1 AS x FROM poll_votes WHERE post_id = ? AND user_id = ?', id, me.id)) return fail(res, 409, 'صوّتت من قبل');
        run('INSERT INTO poll_votes(post_id, user_id, choice, created_at) VALUES (?, ?, ?, ?)', id, me.id, c, now());
      }
      if (action === '/save') {
        if (body.on === false) run('DELETE FROM saved WHERE user_id = ? AND post_id = ?', me.id, id);
        else {
          if (get('SELECT COUNT(*) n FROM saved WHERE user_id = ?', me.id).n >= 200) return fail(res, 400, 'حفظت كثير، احذف شي من المحفوظات');
          run('INSERT OR IGNORE INTO saved(user_id, post_id, created_at) VALUES (?, ?, ?)', me.id, id, now());
        }
      }
      return sendJson(res, 200, extrasView(post, me, false));
    }

    if (method === 'POST' && action === '/block') {
      if (post.user_id === me.id) return fail(res, 400, 'هاي رسالتك');
      run('INSERT OR IGNORE INTO blocks(blocker, blocked, created_at) VALUES (?, ?, ?)', me.id, post.user_id, now());
      return sendJson(res, 200, { ok: true });
    }
  }

  if (method === 'POST' && (m = /^\/api\/replies\/(\d+)\/report$/.exec(p))) {
    const body = await readJson(req, 2000);
    const r = get(`SELECT * FROM replies WHERE id = ? AND status = 'live'`, int(m[1]));
    if (!r) return fail(res, 404, 'الرد اختفى');
    return report(res, 'reply', r.id, me, body.reason, S);
  }

  if (method === 'POST' && p === '/api/account/prefs') {
    const body = await readJson(req, 1000);
    if ('askAlerts' in body) run('UPDATE users SET ask_alerts = ? WHERE id = ?', body.askAlerts ? 1 : 0, me.id);
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'POST' && p === '/api/account/terms') {
    run('UPDATE users SET terms_version = ? WHERE id = ?', TERMS_VERSION, me.id);
    return sendJson(res, 200, { ok: true });
  }

  // Delete my account: my messages, replies, votes, code and logins are wiped. A ban (if any) stays on the phone.
  if (method === 'POST' && p === '/api/account/delete') {
    tx(() => {
      for (const r of all('SELECT id, image, reports FROM posts WHERE user_id = ?', me.id)) {
        deleteImage(r.image);
        // reported messages keep a hidden copy for the usual 30 days (abuse investigations); the rest are wiped now
        if (r.reports > 0) run(`UPDATE posts SET status = CASE WHEN status = 'live' THEN 'removed' ELSE status END, image = NULL WHERE id = ?`, r.id);
        else run(`UPDATE posts SET status = 'removed', text = '', image = NULL WHERE id = ?`, r.id);
      }
      run(`UPDATE replies SET status = 'removed', text = CASE WHEN reports > 0 THEN text ELSE '' END WHERE user_id = ?`, me.id);
      run('DELETE FROM votes WHERE user_id = ?', me.id);
      run('DELETE FROM unlocks WHERE user_id = ?', me.id);
      run('DELETE FROM reactions WHERE user_id = ?', me.id); run('DELETE FROM poll_votes WHERE user_id = ?', me.id); run('DELETE FROM saved WHERE user_id = ?', me.id);
      run('DELETE FROM blocks WHERE blocker = ?', me.id);
      run('DELETE FROM sessions WHERE user_id = ?', me.id);
      run('DELETE FROM push_tokens WHERE user_id = ?', me.id);
      run(`UPDATE users SET token_hash = ?, code_hash = NULL, karma = 0, terms_version = 0,
           device_hash = CASE WHEN banned = 1 THEN device_hash ELSE NULL END WHERE id = ?`, sha256(randomToken()), me.id);
    });
    res.setHeader('Set-Cookie', cookie(COOKIE, '', { maxAge: 0, secure: isHttps(req) }));
    return sendJson(res, 200, { ok: true });
  }

  // Your code is shown once when it's made (the server keeps only a hash). renew=true makes a new one and kills the old.
  if (method === 'POST' && p === '/api/account/code') {
    const body = await readJson(req, 1000);
    if (me.code_hash && !body.renew) return sendJson(res, 200, { hasCode: true });
    let code;
    for (let i = 0; i < 5; i++) { code = newCode(); if (!get('SELECT 1 AS x FROM users WHERE code_hash = ?', codeHash(code))) break; }
    run('UPDATE users SET code_hash = ? WHERE id = ?', codeHash(code), me.id);
    return sendJson(res, 200, { hasCode: true, code });
  }

  // On a new phone: type your code → this phone becomes you (your other phones stay logged in).
  if (method === 'POST' && p === '/api/account/restore') {
    const body = await readJson(req, 1000);
    if (!rateLimit(`restore:${clientIp(req)}`, 8, 15 * 60_000) || !rateLimit(`restoreu:${me.id}`, 8, 15 * 60_000))
      return fail(res, 429, 'محاولات كثيرة، جرّب بعد ربع ساعة');
    if (normCode(body.code).length !== 12) return fail(res, 400, 'الرمز لازم يكون ١٢ حرف ورقم');
    const owner = get('SELECT * FROM users WHERE code_hash = ?', codeHash(body.code));
    if (!owner) return fail(res, 404, 'الرمز غلط، تأكد منه وجرّب مرة ثانية');
    if (owner.id === me.id) return sendJson(res, 200, { ok: true, same: true });
    const fresh = randomToken();
    run('INSERT INTO sessions(token_hash, user_id, created_at) VALUES (?, ?, ?)', sha256(fresh), owner.id, now());
    const dh = deviceHash(req);
    if (dh) run('UPDATE users SET device_hash = ? WHERE id = ?', dh, owner.id);
    res.setHeader('Set-Cookie', cookie(COOKIE, fresh, { maxAge: 400 * 86400, secure: isHttps(req) }));
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'POST' && p === '/api/push/register') {
    const body = await readJson(req, 6000);
    return sendJson(res, registerToken(me.id, String(body.token || ''), String(body.platform || '')) ? 200 : 400, { ok: true });
  }

  if (method === 'POST' && p === '/api/blocks/clear') {
    run('DELETE FROM blocks WHERE blocker = ?', me.id);
    return sendJson(res, 200, { ok: true });
  }

  return fail(res, 404, 'غير موجود');
}

const REASONS = { abuse: 'إساءة أو شتائم', personal: 'كشف معلومات شخصية', spam: 'إزعاج أو سبام', danger: 'تهديد أو خطر', other: 'غير ذلك' };
function report(res, kind, id, me, reason, S) {
  const why = REASONS[reason] ? reason : 'other';
  const table = kind === 'post' ? 'posts' : 'replies';
  const r = run('INSERT OR IGNORE INTO reports(kind, target_id, user_id, reason, created_at) VALUES (?, ?, ?, ?, ?)', kind, id, me.id, why, now());
  if (r.changes) {
    run(`UPDATE ${table} SET reports = reports + 1 WHERE id = ?`, id);
    if (kind === 'post') run(`UPDATE posts SET image_state = 'pending' WHERE id = ? AND image IS NOT NULL`, id);
    notifyAdmin(why === 'danger' ? '🚨 بلاغ «تهديد أو خطر» جديد' : '🚩 بلاغ جديد بانتظار مراجعتك');
    const n = get(`SELECT reports FROM ${table} WHERE id = ?`, id).reports;
    // "تهديد أو خطر" hides at once; anything else after N different people report it.
    if (why === 'danger' || n >= int(S.reportsToHide, 3)) run(`UPDATE ${table} SET status = 'hidden' WHERE id = ? AND status = 'live'`, id);
  }
  return sendJson(res, 200, { ok: true });
}

/* ---------- admin password: the one set from the dashboard wins over the install-time one ---------- */
function makeHash(pw) { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`; }
function checkHash(pw, stored) {
  const [salt, hash] = String(stored || '').split(':'); if (!salt || !hash) return false;
  const got = crypto.scryptSync(pw, salt, 32), want = Buffer.from(hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function checkAdminPassword(pw) {
  const stored = getSettings().adminPassHash;
  if (stored) {
    const [salt, hash] = stored.split(':');
    const got = crypto.scryptSync(pw, salt, 32);
    return got.length === Buffer.from(hash, 'hex').length && crypto.timingSafeEqual(got, Buffer.from(hash, 'hex'));
  }
  const a = Buffer.from(pw), b = Buffer.from(ADMIN_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ---------- daily backup of the database (VACUUM INTO), last 14 kept ---------- */
function backupNow() {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const name = `hon-${new Date().toISOString().slice(0, 10)}.db`;
    const file = path.join(BACKUP_DIR, name);
    fs.rmSync(file, { force: true });
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const files = listBackups();
    for (const f of files.slice(KEEP_BACKUPS)) fs.rmSync(path.join(BACKUP_DIR, f.name), { force: true });
    setSetting('lastBackup', String(Date.now()));
    return name;
  } catch (e) { console.error('backup failed', e); return null; }
}
function listBackups() {
  try {
    return fs.readdirSync(BACKUP_DIR).filter((f) => /^hon-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().reverse()
      .map((name) => ({ name, size: fs.statSync(path.join(BACKUP_DIR, name)).size }));
  } catch { return []; }
}
setTimeout(() => { if (Date.now() - int(getSettings().lastBackup, 0) > 20 * HOUR) backupNow(); }, 30_000).unref();
setInterval(() => { if (Date.now() - int(getSettings().lastBackup, 0) > 23 * HOUR) backupNow(); }, HOUR).unref();

/* ---------- admin API ---------- */
async function adminApi(req, res, url) {
  const p = url.pathname, method = req.method;
  if (method === 'POST' && p === '/api/admin/login') {
    const body = await readJson(req, 2000);
    if (!rateLimit(`login:${clientIp(req)}`, 8, 15 * 60_000)) return fail(res, 429, 'محاولات كثيرة، جرّب بعد ربع ساعة');
    const name = cleanText(body.name, 40);
    let sess;
    if (name) {   // a helper moderator
      const mod = get('SELECT * FROM moderators WHERE name = ? AND active = 1', name);
      if (!mod || !checkHash(String(body.password || ''), mod.pass_hash)) return fail(res, 401, 'الاسم أو كلمة السر غلط');
      run('UPDATE moderators SET last_login = ? WHERE id = ?', now(), mod.id);
      sess = { exp: now() + 12 * HOUR, role: 'mod', who: mod.name, modId: mod.id };
    } else {
      if (!checkAdminPassword(String(body.password || ''))) return fail(res, 401, 'كلمة السر غلط');
      sess = { exp: now() + 7 * DAY, role: 'owner', who: 'المالك' };
    }
    const tok = randomToken();
    adminSessions.set(tok, sess);
    audit(sess.who, 'دخل للوحة', '');
    res.setHeader('Set-Cookie', `ftt_admin=${tok}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.round((sess.exp - now()) / 1000)}${isHttps(req) ? '; Secure' : ''}`);
    return sendJson(res, 200, { ok: true, role: sess.role });
  }
  const sess = adminSession(req);
  if (!sess) return fail(res, 401, 'سجّل دخول');
  if (sess.role !== 'owner' && !MOD_ALLOWED.some((r) => r.test(`${method} ${p}`))) return fail(res, 403, 'هاي الصلاحية لصاحب التطبيق بس');
  if (method === 'POST' && p !== '/api/admin/logout') {
    const named = AUDIT_NAMES.find(([r]) => r.test(p));
    if (named) res.on('finish', () => {
      if (res.statusCode >= 400) return;
      const target = p.replace(named[0], named[2]).replace(/^(post|reply)/, (k) => KIND_AR[k]);
      audit(sess.who, p.replace(named[0], named[1]), named[2] ? target : '');
    });
  }
  let m0;

  if (method === 'GET' && p === '/api/admin/me') return sendJson(res, 200, { role: sess.role, who: sess.who });
  if (method === 'POST' && p === '/api/admin/weekly') return sendJson(res, 200, { report: weeklyReport(true) });

  /* ----- helper moderators (owner only) ----- */
  if (method === 'GET' && p === '/api/admin/mods') {
    const mods = all('SELECT id, name, active, created_at, last_login FROM moderators ORDER BY id').map((x) => ({
      ...x, actions: get('SELECT COUNT(*) n FROM audit_log WHERE who = ? AND at > ?', x.name, now() - 30 * DAY).n }));
    const who = url.searchParams.get('who') || '';
    const log = all(`SELECT * FROM audit_log ${who ? 'WHERE who = ?' : ''} ORDER BY id DESC LIMIT 200`, ...(who ? [who] : []));
    return sendJson(res, 200, { mods, log });
  }
  if (method === 'POST' && p === '/api/admin/mods') {
    const body = await readJson(req, 2000);
    const name = cleanText(body.name, 40), pw = String(body.password || '');
    if (name.length < 2 || name === 'المالك') return fail(res, 400, 'اكتب اسم للمشرف');
    if (pw.length < 8) return fail(res, 400, 'كلمة سر المشرف لازم تكون ٨ أحرف أو أكثر');
    if (get('SELECT 1 AS x FROM moderators WHERE name = ?', name)) return fail(res, 409, 'في مشرف بنفس الاسم');
    run('INSERT INTO moderators(name, pass_hash, created_at) VALUES (?, ?, ?)', name, makeHash(pw), now());
    return sendJson(res, 201, { ok: true });
  }
  if (method === 'POST' && (m0 = /^\/api\/admin\/mod\/(\d+)\/(disable|enable|delete|password)$/.exec(p))) {
    const mod = get('SELECT * FROM moderators WHERE id = ?', int(m0[1]));
    if (!mod) return fail(res, 404, 'غير موجود');
    if (m0[2] === 'password') {
      const body = await readJson(req, 2000);
      if (String(body.password || '').length < 8) return fail(res, 400, 'كلمة السر لازم تكون ٨ أحرف أو أكثر');
      run('UPDATE moderators SET pass_hash = ? WHERE id = ?', makeHash(String(body.password)), mod.id);
    }
    if (m0[2] === 'disable' || m0[2] === 'enable') run('UPDATE moderators SET active = ? WHERE id = ?', m0[2] === 'enable' ? 1 : 0, mod.id);
    if (m0[2] === 'delete') run('DELETE FROM moderators WHERE id = ?', mod.id);
    // a changed, disabled or deleted moderator is logged out everywhere
    for (const [k, v] of adminSessions) if (v.modId === mod.id) adminSessions.delete(k);
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'GET' && p === '/api/admin/overview') {
    const t = now();
    const stats = {
      livePosts: get(`SELECT COUNT(*) n FROM posts WHERE status='live' AND expires_at > ?`, t).n,
      postsToday: get(`SELECT COUNT(*) n FROM posts WHERE created_at > ?`, t - DAY).n,
      repliesToday: get(`SELECT COUNT(*) n FROM replies WHERE created_at > ?`, t - DAY).n,
      activeUsers: get(`SELECT COUNT(*) n FROM users WHERE last_seen > ?`, t - DAY).n,
      users: get(`SELECT COUNT(*) n FROM users WHERE token_hash != 'system:hon'`).n,
      pending: get(`SELECT COUNT(*) n FROM posts WHERE status='hidden'`).n + get(`SELECT COUNT(*) n FROM replies WHERE status='hidden'`).n,
      images: get(`SELECT COUNT(*) n FROM posts WHERE image IS NOT NULL AND image_state = 'pending' AND status = 'live' AND expires_at > ?`, t).n,
    };
    const images = all(`SELECT id, text, cat, image, user_id, reports, created_at, expires_at FROM posts
      WHERE image IS NOT NULL AND image_state = 'pending' AND status = 'live' AND expires_at > ? ORDER BY created_at ASC LIMIT 100`, t)
      .map((x) => ({ ...x, image: `/u/${x.image}`, author: get('SELECT karma, banned, created_at FROM users WHERE id = ?', x.user_id) }));
    const queue = all(`
      SELECT 'post' AS kind, p.id, p.text, p.image, p.cat, p.locked, p.user_id, p.up, p.down, p.reports, p.status, p.created_at, p.expires_at, NULL AS post_id,
             (SELECT GROUP_CONCAT(reason) FROM reports WHERE kind='post' AND target_id=p.id) AS reasons
      FROM posts p WHERE p.status = 'hidden' OR (p.reports > 0 AND p.status = 'live')
      UNION ALL
      SELECT 'reply', r.id, r.text, NULL, NULL, 0, r.user_id, 0, 0, r.reports, r.status, r.created_at, NULL, r.post_id,
             (SELECT GROUP_CONCAT(reason) FROM reports WHERE kind='reply' AND target_id=r.id)
      FROM replies r WHERE r.status = 'hidden' OR (r.reports > 0 AND r.status = 'live')
      ORDER BY created_at DESC LIMIT 200`).map((x) => ({
        ...x, image: x.image ? `/u/${x.image}` : null,
        author: get('SELECT karma, banned FROM users WHERE id = ?', x.user_id),
        reasons: (x.reasons || '').split(',').filter(Boolean).map((r) => REASONS[r] || r),
      }));
    const recent = all(`SELECT id, text, cat, image, locked, up, down, reports, status, user_id, created_at, expires_at,
      (SELECT COUNT(*) FROM unlocks u WHERE u.post_id = posts.id) AS opens FROM posts ORDER BY id DESC LIMIT 60`)
      .map((x) => ({ ...x, image: x.image ? `/u/${x.image}` : null }));
    const settings = { ...getSettings() }; delete settings.adminPassHash; delete settings.adminUserId; delete settings.lastBackup; delete settings.shareSecret;
    if (sess.role !== 'owner') for (const k of Object.keys(settings)) if (k !== 'testMode') delete settings[k];
    let weekly = null; try { weekly = JSON.parse(getSettings().weeklyReport || 'null'); } catch {}
    return sendJson(res, 200, { stats, queue, images, recent, settings, reasons: REASONS, categories: CATEGORIES, weekly, role: sess.role, who: sess.who });
  }

  if (method === 'POST' && (m0 = /^\/api\/admin\/image\/(\d+)\/(approve|reject)$/.exec(p))) {
    const id = int(m0[1]); const row = get('SELECT * FROM posts WHERE id = ?', id);
    if (!row) return fail(res, 404, 'غير موجود');
    if (m0[2] === 'approve') run(`UPDATE posts SET image_state = 'ok' WHERE id = ?`, id);
    else { deleteImage(row.image); run(`UPDATE posts SET image = NULL, image_state = 'ok' WHERE id = ?`, id); }
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'GET' && p === '/api/admin/system') {
    let dbSize = 0; try { dbSize = fs.statSync(path.join(DATA_DIR, 'freetotalk.db')).size; } catch {}
    let uploads = 0; try { uploads = fs.readdirSync(UPLOAD_DIR).length; } catch {}
    return sendJson(res, 200, {
      uptime: Date.now() - STARTED, memory: process.memoryUsage().rss, node: process.version,
      dbSize, uploads, push: pushEnabled(), pushKeyFile: fs.existsSync(FIREBASE_KEY_PATH),
      lastBackup: int(getSettings().lastBackup, 0), backups: listBackups(),
      passwordSetHere: !!getSettings().adminPassHash, errors: recentErrors.slice(0, 20),
      adminPhone: int(getSettings().adminUserId, 0) ? { linked: true, tokens: get('SELECT COUNT(*) n FROM push_tokens WHERE user_id = ?', int(getSettings().adminUserId, 0)).n } : { linked: false },
    });
  }

  if (method === 'POST' && p === '/api/admin/backup') {
    const name = backupNow();
    return name ? sendJson(res, 200, { ok: true, name }) : fail(res, 500, 'ما زبط النسخ الاحتياطي');
  }

  if (method === 'GET' && (m0 = /^\/api\/admin\/backup\/(hon-\d{4}-\d{2}-\d{2}\.db)$/.exec(p))) {
    const file = path.join(BACKUP_DIR, m0[1]);
    let st; try { st = fs.statSync(file); } catch { return fail(res, 404, 'غير موجود'); }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size,
      'Content-Disposition': `attachment; filename="${m0[1]}"`, 'Cache-Control': 'no-store', ...SEC_HEADERS });
    return fs.createReadStream(file).pipe(res);
  }

  if (method === 'POST' && p === '/api/admin/password') {
    const body = await readJson(req, 2000);
    if (!checkAdminPassword(String(body.current || ''))) return fail(res, 401, 'كلمة السر الحالية غلط');
    const next = String(body.next || '');
    if (next.length < 10) return fail(res, 400, 'كلمة السر الجديدة لازم تكون ١٠ أحرف أو أكثر');
    const salt = crypto.randomBytes(16).toString('hex');
    setSetting('adminPassHash', `${salt}:${crypto.scryptSync(next, salt, 32).toString('hex')}`);
    const mine = parseCookies(req).ftt_admin;
    for (const [k, v] of [...adminSessions]) if (k !== mine && v.role === 'owner') adminSessions.delete(k);   // log out every other owner device
    return sendJson(res, 200, { ok: true });
  }

  // Upload a new Firebase server key (after deleting the old one in Google Cloud) — no server login needed.
  if (method === 'POST' && p === '/api/admin/firebase-key') {
    const body = await readJson(req, 20_000);
    let k; try { k = JSON.parse(String(body.json || '')); } catch { return fail(res, 400, 'الملف مش JSON'); }
    if (!k || k.type !== 'service_account' || !k.private_key || !k.client_email || !k.project_id)
      return fail(res, 400, 'هاد مش ملف مفتاح خدمة Firebase (service account)');
    try { crypto.createPrivateKey(k.private_key); } catch { return fail(res, 400, 'المفتاح اللي بالملف مش سليم'); }
    fs.writeFileSync(FIREBASE_KEY_PATH, JSON.stringify(k), { mode: 0o600 });
    return sendJson(res, 200, { ok: true, project: k.project_id, push: pushEnabled() });
  }

  let m;
  if (method === 'POST' && (m = /^\/api\/admin\/(post|reply)\/(\d+)\/(restore|hide|remove|ban|unban)$/.exec(p))) {
    const [, kind, idS, act] = m; const id = int(idS);
    const table = kind === 'post' ? 'posts' : 'replies';
    const row = get(`SELECT * FROM ${table} WHERE id = ?`, id);
    if (!row) return fail(res, 404, 'غير موجود');
    if (act === 'restore') { run(`UPDATE ${table} SET status = 'live', reports = 0 WHERE id = ?`, id); run('DELETE FROM reports WHERE kind = ? AND target_id = ?', kind, id); }
    if (act === 'hide') run(`UPDATE ${table} SET status = 'hidden' WHERE id = ?`, id);
    if (act === 'remove') { run(`UPDATE ${table} SET status = 'removed' WHERE id = ?`, id); if (kind === 'post') { deleteImage(row.image); run('UPDATE posts SET image = NULL WHERE id = ?', id); } }
    if (act === 'ban') {
      const dev = get('SELECT device_hash FROM users WHERE id = ?', row.user_id)?.device_hash;
      if (dev) { run('INSERT OR IGNORE INTO banned_devices(device_hash, created_at) VALUES (?, ?)', dev, now()); run('UPDATE users SET banned = 1 WHERE device_hash = ?', dev); }
      run('UPDATE users SET banned = 1 WHERE id = ?', row.user_id); run(`UPDATE posts SET status='removed' WHERE user_id = ? AND status != 'removed'`, row.user_id); run(`UPDATE replies SET status='removed' WHERE user_id = ?`, row.user_id); }
    if (act === 'unban') {
      const dev = get('SELECT device_hash FROM users WHERE id = ?', row.user_id)?.device_hash;
      if (dev) { run('DELETE FROM banned_devices WHERE device_hash = ?', dev); run('UPDATE users SET banned = 0 WHERE device_hash = ?', dev); }
      run('UPDATE users SET banned = 0 WHERE id = ?', row.user_id);
    }
    if (kind === 'post') recomputeKarma(row.user_id);
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'POST' && p === '/api/admin/settings') {
    const body = await readJson(req, 200_000);
    const allowed = { testMode: (v) => (v ? '1' : '0'), postTtlHours: (v) => String(Math.min(72, Math.max(1, int(v, 24)))),
      reportsToHide: (v) => String(Math.max(1, int(v, 3))), downvotesToHide: (v) => String(Math.max(2, int(v, 5))),
      postsPerHour: (v) => String(Math.max(1, int(v, 5))), repliesPerHour: (v) => String(Math.max(1, int(v, 30))),
      bannedWords: (v) => String(v || '').slice(0, 100_000),
      imageReview: (v) => (['new', 'all', 'off'].includes(v) ? v : 'new') };
    for (const [k, f] of Object.entries(allowed)) if (k in body) setSetting(k, f(body[k]));
    return sendJson(res, 200, { ok: true, settings: getSettings() });
  }
  /* ----- statistics for the overview ----- */
  if (method === 'GET' && p === '/api/admin/stats') {
    const t = now(), days = [];
    for (let i = 13; i >= 0; i--) days.push(dayKey(t - i * DAY));
    const since = t - 14 * DAY;
    const by = (rows) => { const m = Object.fromEntries(days.map((d) => [d, 0])); for (const r of rows) if (r.d in m) m[r.d] += r.n; return days.map((d) => m[d]); };
    const perDay = (table, col = 'created_at', extra = '') => by(all(`SELECT ${col} AS c FROM ${table} WHERE ${col} > ? ${extra}`, since).map((r) => ({ d: dayKey(r.c), n: 1 })));
    const active = by(all('SELECT day AS d, COUNT(*) AS n FROM daily_active WHERE day >= ? GROUP BY day', days[0]));
    const week = t - 7 * DAY;
    const cats = Object.fromEntries(Object.keys(CATEGORIES).map((k) => [k, 0]));
    for (const r of all('SELECT cat, COUNT(*) AS n FROM posts WHERE created_at > ? AND official = 0 GROUP BY cat', week)) if (r.cat in cats) cats[r.cat] = r.n;
    const hours = Array(24).fill(0);
    for (const r of all('SELECT created_at AS c FROM posts WHERE created_at > ? AND official = 0', week)) hours[new Date(r.c + 2 * HOUR).getUTCHours()]++;
    const places = all(`SELECT ROUND(lat, 2) AS la, ROUND(lng, 2) AS ln, COUNT(*) AS n FROM posts WHERE created_at > ? AND official = 0
      GROUP BY la, ln ORDER BY n DESC LIMIT 8`, week).map((r) => ({ ...r, name: (TEST_SPOTS.find((s2) => distanceM(r.la, r.ln, s2.lat, s2.lng) < 900) || {}).name || '' }));
    const total = {
      users: get(`SELECT COUNT(*) n FROM users WHERE token_hash != 'system:hon'`).n,
      businesses: get('SELECT COUNT(*) n FROM businesses WHERE plan_until > ?', t).n,
      income30: get('SELECT COALESCE(SUM(amount), 0) n FROM payments WHERE created_at > ?', t - 30 * DAY).n,
      locked: get('SELECT COUNT(*) n FROM posts WHERE locked = 1 AND created_at > ?', week).n,
      unlocks: get('SELECT COUNT(*) n FROM unlocks WHERE created_at > ?', week).n,
    };
    return sendJson(res, 200, {
      days, posts: perDay('posts', 'created_at', 'AND official = 0'), replies: perDay('replies'), active,
      newUsers: perDay('users', 'created_at', "AND token_hash != 'system:hon'"), cats, hours, places, total,
      refs: all(`SELECT ref, SUM(CASE WHEN kind = 'visit' THEN n ELSE 0 END) AS visits, SUM(CASE WHEN kind = 'android' THEN n ELSE 0 END) AS android,
          SUM(CASE WHEN kind = 'signup' THEN n ELSE 0 END) AS signups FROM ref_hits WHERE day >= ? GROUP BY ref ORDER BY signups DESC, visits DESC LIMIT 20`, dayKey(t - 29 * DAY)),
    });
  }

  /* ----- devices (anonymous accounts) ----- */
  if (method === 'GET' && p === '/api/admin/users') {
    const filter = url.searchParams.get('f') || 'active';
    const where = filter === 'banned' ? 'u.banned = 1' : filter === 'reported' ? 'rep > 0' : filter === 'new' ? 'u.created_at > ' + (now() - DAY) : 'u.last_seen > ' + (now() - 7 * DAY);
    const rows = all(`SELECT * FROM (
        SELECT u.id, u.created_at, u.last_seen, u.karma, u.banned, u.device_hash IS NOT NULL AS app,
          (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id) AS posts,
          (SELECT COUNT(*) FROM replies r WHERE r.user_id = u.id) AS replies,
          (SELECT COALESCE(SUM(p.reports), 0) FROM posts p WHERE p.user_id = u.id) + (SELECT COALESCE(SUM(r.reports), 0) FROM replies r WHERE r.user_id = u.id) AS rep,
          (SELECT name FROM businesses b WHERE b.user_id = u.id) AS biz
        FROM users u WHERE u.token_hash != 'system:hon') u
      WHERE ${where} ORDER BY ${filter === 'reported' ? 'rep DESC' : 'last_seen DESC'} LIMIT 200`);
    return sendJson(res, 200, { users: rows, adminUserId: int(getSettings().adminUserId, 0) });
  }
  if (method === 'POST' && (m0 = /^\/api\/admin\/user\/(\d+)\/(ban|unban)$/.exec(p))) {
    const uid = int(m0[1]); const u = get('SELECT * FROM users WHERE id = ?', uid);
    if (!u || uid === SYSTEM_ID) return fail(res, 404, 'غير موجود');
    const on = m0[2] === 'ban' ? 1 : 0;
    if (u.device_hash) {
      if (on) run('INSERT OR IGNORE INTO banned_devices(device_hash, created_at) VALUES (?, ?)', u.device_hash, now());
      else run('DELETE FROM banned_devices WHERE device_hash = ?', u.device_hash);
      run('UPDATE users SET banned = ? WHERE device_hash = ?', on, u.device_hash);
    }
    run('UPDATE users SET banned = ? WHERE id = ?', on, uid);
    if (on) { run(`UPDATE posts SET status='removed' WHERE user_id = ? AND status != 'removed'`, uid); run(`UPDATE replies SET status='removed' WHERE user_id = ?`, uid); }
    return sendJson(res, 200, { ok: true });
  }

  /* ----- messages: search everything ----- */
  if (method === 'GET' && p === '/api/admin/posts') {
    const q = (url.searchParams.get('q') || '').trim(), st = url.searchParams.get('status') || 'all', cat = url.searchParams.get('cat') || '';
    const conds = ['1 = 1'], args = [];
    if (q) { conds.push('p.text LIKE ?'); args.push(`%${q}%`); }
    if (st === 'live') { conds.push(`p.status = 'live' AND p.expires_at > ?`); args.push(now()); }
    else if (st !== 'all') { conds.push('p.status = ?'); args.push(st); }
    if (st === 'official') { conds.pop(); args.pop(); conds.push(`p.official = 1 AND p.status != 'removed'`); }
    if (cat === 'locked') conds.push('p.locked = 1'); else if (CATEGORIES[cat]) { conds.push('p.cat = ?'); args.push(cat); }
    const rows = all(`SELECT p.id, p.text, p.cat, p.image, p.locked, p.official, p.reach_km, p.biz_id, p.up, p.down, p.reports, p.status, p.user_id,
        p.created_at, p.expires_at, p.lat, p.lng, (SELECT COUNT(*) FROM replies r WHERE r.post_id = p.id) AS replies,
        (SELECT COUNT(*) FROM unlocks u WHERE u.post_id = p.id) AS opens, (SELECT name FROM businesses b WHERE b.id = p.biz_id) AS biz
      FROM posts p WHERE ${conds.join(' AND ')} ORDER BY p.id DESC LIMIT 150`, ...args)
      .map((x) => ({ ...x, image: x.image ? `/u/${x.image}` : null }));
    return sendJson(res, 200, { posts: rows });
  }
  if (method === 'GET' && (m0 = /^\/api\/admin\/post\/(\d+)\/replies$/.exec(p))) {
    return sendJson(res, 200, { replies: all('SELECT id, text, status, reports, user_id, created_at FROM replies WHERE post_id = ? ORDER BY id', int(m0[1])) });
  }
  // paid extension: keep a message up for more days
  if (method === 'POST' && (m0 = /^\/api\/admin\/post\/(\d+)\/extend$/.exec(p))) {
    const body = await readJson(req, 1000);
    const row = get('SELECT * FROM posts WHERE id = ?', int(m0[1]));
    if (!row) return fail(res, 404, 'غير موجود');
    const days = Math.min(30, Math.max(1, int(body.days, 1)));
    const until = Math.min(now() + 60 * DAY, Math.max(row.expires_at, now()) + days * DAY);
    run(`UPDATE posts SET expires_at = ?, status = CASE WHEN status = 'removed' THEN status ELSE 'live' END WHERE id = ?`, until, row.id);
    if (num(body.amount, 0) > 0) run('INSERT INTO payments(biz_id, amount, what, created_at) VALUES (?, ?, ?, ?)', row.biz_id, num(body.amount), `تمديد رسالة #${row.id} ${days} يوم`, now());
    return sendJson(res, 200, { ok: true, until });
  }

  /* ----- official announcements from طيف ----- */
  if (method === 'POST' && p === '/api/admin/announce') {
    const body = await readJson(req, 2_500_000);
    const text = cleanText(body.text, 500);
    if (text.length < 3) return fail(res, 400, 'اكتب نص الإعلان');
    const spot = TEST_SPOTS.find((x) => x.id === body.spot);
    const lat = spot ? spot.lat : num(body.lat), lng = spot ? spot.lng : num(body.lng);
    const reach = body.spot === 'all' ? 0 : Math.min(50, Math.max(0.5, num(body.reach, 2)));
    if (body.spot !== 'all' && !validCoords(lat, lng)) return fail(res, 400, 'اختار المكان');
    let image = null;
    if (body.image) { const r = saveImage(body.image); if (r.error) return fail(res, 400, r.error); image = r.name; }
    const days = Math.min(60, Math.max(1, int(body.days, 3)));
    // optional: publish later (up to 60 days ahead)
    const at = num(body.at, 0), later = at > now() + 60_000;
    if (later && at > now() + 60 * DAY) return fail(res, 400, 'أبعد موعد مسموح بعد ٦٠ يوم');
    const t = later ? Math.round(at) : now();
    const r = run(`INSERT INTO posts(user_id, cat, text, image, lat, lng, created_at, expires_at, official, reach_km, image_state, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'ok', ?)`,
      SYSTEM_ID, CATEGORIES[body.cat] ? body.cat : 'alert', text, image, validCoords(lat, lng) ? lat : 0, validCoords(lat, lng) ? lng : 0, t, t + days * DAY, reach, later ? 'scheduled' : 'live');
    return sendJson(res, 201, { ok: true, id: Number(r.lastInsertRowid), scheduled: later });
  }
  if (method === 'POST' && (m0 = /^\/api\/admin\/schedule\/(\d+)\/cancel$/.exec(p))) {
    const row = get(`SELECT * FROM posts WHERE id = ? AND status = 'scheduled'`, int(m0[1]));
    if (!row) return fail(res, 404, 'الإعلان مش مجدول أو انتشر');
    deleteImage(row.image); run('DELETE FROM posts WHERE id = ?', row.id);
    return sendJson(res, 200, { ok: true });
  }

  /* ----- shops (verified, paid) ----- */
  if (method === 'GET' && p === '/api/admin/businesses') {
    const rows = all(`SELECT b.*, (SELECT COUNT(*) FROM posts p WHERE p.biz_id = b.id) AS posts,
        (SELECT COALESCE(SUM(amount), 0) FROM payments y WHERE y.biz_id = b.id) AS paid FROM businesses b ORDER BY b.plan_until DESC`);
    const payments = all('SELECT y.*, b.name FROM payments y LEFT JOIN businesses b ON b.id = y.biz_id ORDER BY y.id DESC LIMIT 50');
    return sendJson(res, 200, { businesses: rows, payments });
  }
  if (method === 'POST' && p === '/api/admin/businesses') {
    const body = await readJson(req, 5000);
    const name = cleanText(body.name, 60), phone = String(body.phone || '').replace(/[^\d+]/g, '').slice(0, 20), wa = String(body.whatsapp || '').replace(/[^\d]/g, '').slice(0, 20);
    if (name.length < 2) return fail(res, 400, 'اكتب اسم المحل');
    const days = Math.min(400, Math.max(1, int(body.days, 30))), maxHours = [24, 48, 72, 168].includes(int(body.maxHours)) ? int(body.maxHours) : 72;
    if (body.id) {
      const b = get('SELECT * FROM businesses WHERE id = ?', int(body.id));
      if (!b) return fail(res, 404, 'غير موجود');
      run('UPDATE businesses SET name = ?, phone = ?, whatsapp = ?, note = ?, max_hours = ? WHERE id = ?', name, phone, wa, cleanText(body.note, 300), maxHours, b.id);
      bizCache.delete(b.id);
      return sendJson(res, 200, { ok: true });
    }
    // the shop owner's phone is linked by the secret code shown in their طيف app (حسابي)
    const owner = get('SELECT * FROM users WHERE code_hash = ?', codeHash(body.code));
    if (!owner) return fail(res, 404, 'ما لقينا حساب بهالرمز. الرمز موجود بتطبيق صاحب المحل ← حسابي');
    if (get('SELECT 1 AS x FROM businesses WHERE user_id = ?', owner.id)) return fail(res, 409, 'هاد الحساب مربوط بمحل من قبل');
    const r = run('INSERT INTO businesses(user_id, name, phone, whatsapp, note, max_hours, plan_until, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      owner.id, name, phone, wa, cleanText(body.note, 300), maxHours, now() + days * DAY, now());
    if (num(body.amount, 0) > 0) run('INSERT INTO payments(biz_id, amount, what, created_at) VALUES (?, ?, ?, ?)', Number(r.lastInsertRowid), num(body.amount), `اشتراك ${days} يوم`, now());
    return sendJson(res, 201, { ok: true });
  }
  if (method === 'POST' && (m0 = /^\/api\/admin\/business\/(\d+)\/(renew|stop|delete)$/.exec(p))) {
    const body = await readJson(req, 2000);
    const b = get('SELECT * FROM businesses WHERE id = ?', int(m0[1]));
    if (!b) return fail(res, 404, 'غير موجود');
    if (m0[2] === 'renew') {
      const days = Math.min(400, Math.max(1, int(body.days, 30)));
      run('UPDATE businesses SET plan_until = ? WHERE id = ?', Math.max(b.plan_until, now()) + days * DAY, b.id);
      if (num(body.amount, 0) > 0) run('INSERT INTO payments(biz_id, amount, what, created_at) VALUES (?, ?, ?, ?)', b.id, num(body.amount), `تجديد ${days} يوم`, now());
    }
    if (m0[2] === 'stop') run('UPDATE businesses SET plan_until = ? WHERE id = ?', now() - 1, b.id);
    if (m0[2] === 'delete') { run('UPDATE posts SET biz_id = NULL WHERE biz_id = ?', b.id); run('DELETE FROM businesses WHERE id = ?', b.id); }
    bizCache.delete(b.id);
    return sendJson(res, 200, { ok: true });
  }

  /* ----- link the owner's phone so reports reach it as notifications ----- */
  if (method === 'POST' && p === '/api/admin/link-phone') {
    const body = await readJson(req, 1000);
    if (body.unlink) { setSetting('adminUserId', '0'); return sendJson(res, 200, { ok: true }); }
    const u = get('SELECT * FROM users WHERE code_hash = ?', codeHash(body.code));
    if (!u) return fail(res, 404, 'ما لقينا حساب بهالرمز. افتح طيف على جوالك ← حسابي ← رمزك السري');
    setSetting('adminUserId', String(u.id));
    const tokens = get('SELECT COUNT(*) n FROM push_tokens WHERE user_id = ?', u.id).n;
    if (tokens) notifyUsers([u.id], { title: '🛡️ لوحة طيف', body: 'تم ربط جوالك. رح توصلك تنبيهات البلاغات هون.', url: '/admin' });
    return sendJson(res, 200, { ok: true, tokens });
  }

  if (method === 'POST' && p === '/api/admin/logout') {
    adminSessions.delete(parseCookies(req).ftt_admin);
    res.setHeader('Set-Cookie', 'ftt_admin=; Path=/; Max-Age=0');
    return sendJson(res, 200, { ok: true });
  }
  return fail(res, 404, 'غير موجود');
}

/* ---------- static ---------- */
function serveFile(req, res, file, cache) {
  let st; try { st = fs.statSync(file); } catch { return false; }
  if (!st.isFile()) return false;
  const type = MIME[path.extname(file).toLowerCase()];
  if (!type) return false;
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers = { 'Content-Type': type, 'Cache-Control': cache, ETag: etag, ...SEC_HEADERS };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(), true; }
  headers['Content-Length'] = st.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end(), true;
  fs.createReadStream(file).pipe(res);
  return true;
}
const htmlEsc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const CAT_COLOR = { ask: '#2f6fdb', alert: '#e2531d', lost: '#8e44ad', offer: '#1e9e63', chat: '#7a8094' };
function sharePage(req, res, id, sig) {
  const post = sig === shareSig(id) && get(`SELECT * FROM posts WHERE id = ? AND status = 'live' AND expires_at > ?`, id, now());
  if (!post) return notFound(req, res);
  if (!isBot(req) && req.method === 'GET') refHit('share', 'visit');
  const biz = post.biz_id ? bizView(post.biz_id) : null;
  const spot = TEST_SPOTS.find((x) => distanceM(post.lat, post.lng, x.lat, x.lng) < 1500);
  const where = post.official && !post.reach_km ? 'لكل المناطق' : spot ? `قريب من ${spot.name}` : 'بالخليل';
  const hoursLeft = Math.max(1, Math.ceil((post.expires_at - now()) / HOUR));
  const arN = (x) => String(x).replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]);
  const left = hoursLeft >= 48 ? `باقي ${arN(Math.ceil(hoursLeft / 24))} يوم` : `باقي ${arN(hoursLeft)} ساعة`;
  const text = post.locked ? '' : post.text;
  let poll = [];
  if (post.poll && !post.locked) { try { poll = JSON.parse(post.poll); } catch {} }
  const replies = get(`SELECT COUNT(*) n FROM replies WHERE post_id = ? AND status = 'live'`, id).n;
  const desc = post.locked ? 'رسالة مقفولة ما بتنقرأ إلا بمكانها. روح للمكان وافتحها بطيف 🔒' : text.slice(0, 160);
  const title = post.official ? 'طيف الرسمي' : biz ? `${biz.name} على طيف` : `${CATEGORIES[post.cat] || 'رسالة'} على طيف`;
  const img = !post.locked && post.image && post.image_state === 'ok' ? `/u/${post.image}` : '';
  let tpl = ''; try { tpl = fs.readFileSync(path.join(PUBLIC_DIR, 'message.html'), 'utf8'); } catch { return notFound(req, res); }
  const fill = {
    TITLE: htmlEsc(title), DESC: htmlEsc(desc), URL: htmlEsc(shareUrl(id)), OG_IMAGE: `${PUBLIC_URL}/og.png`,
    CAT: htmlEsc(post.official ? '📣 طيف الرسمي' : CATEGORIES[post.cat] || ''), COLOR: post.official ? '#ffcf3d' : CAT_COLOR[post.cat] || '#7a8094',
    BIZ: biz ? `<p class="m-biz">🏪 <b>${htmlEsc(biz.name)}</b> ✓</p>` : '',
    BODY: post.locked ? '<p class="m-locked">🔒 رسالة مقفولة. ما بتنقرأ إلا لما توصل لمكانها.</p>' : `<p class="m-text">${htmlEsc(text)}</p>`,
    POLL: poll.length ? `<ul class="m-poll">${poll.map((o) => `<li>${htmlEsc(o)}</li>`).join('')}</ul><p class="m-sub">صوّت من تطبيق طيف</p>` : '',
    IMAGE: img ? `<img class="m-img" src="${img}" alt="">` : '',
    WHERE: htmlEsc(where), LEFT: htmlEsc(left), REPLIES: replies ? `💬 ${arN(replies)} رد` : '',
  };
  const html = tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => fill[k] ?? '');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex', ...SEC_HEADERS });
  res.end(req.method === 'HEAD' ? undefined : html);
}
function notFound(req, res) {
  let html = ''; try { html = fs.readFileSync(path.join(PUBLIC_DIR, '404.html')); } catch {}
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...SEC_HEADERS });
  res.end(req.method === 'HEAD' ? undefined : html);
}
function safeJoin(base, rel) {
  if (rel.includes('\0')) return null;
  const p = path.normalize(path.join(base, rel));
  return p.startsWith(base + path.sep) ? p : null;
}

/* ---------- server ---------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (p === '/healthz') {
      try { get('SELECT 1 AS x'); } catch { return sendJson(res, 503, { ok: false }); }
      return sendJson(res, 200, { ok: true });
    }
    // Short link for testers: always the newest Android build from GitHub.
    if (p === '/android' || p === '/android/') {
      if (!isBot(req)) refHit(url.searchParams.get('ref'), 'android');
      res.writeHead(302, { Location: 'https://github.com/alshaheedlib-beep/free-to-talk/releases/latest/download/hon.apk', 'Cache-Control': 'no-store' });
      return res.end();
    }

    if (p.startsWith('/api/')) {
      if (req.method !== 'GET' && !sameOrigin(req)) return fail(res, 403, 'طلب مرفوض');
      if (p.startsWith('/api/admin/')) return await adminApi(req, res, url);
      const me = currentUser(req, res);
      return await api(req, res, url, me);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'غير مسموح');

    if (p.startsWith('/u/')) {
      const name = p.slice(3);
      // only images of posts that are still visible
      const post = /^[a-f0-9]{24}\.(jpg|png|webp)$/.test(name) && get(`SELECT id, user_id, image_state FROM posts WHERE image = ? AND status = 'live' AND expires_at > ?`, name, now());
      const viewer = post && post.image_state !== 'ok' ? userFromCookie(req) : null;
      const allowed = post && (post.image_state === 'ok' || (viewer && viewer.id === post.user_id));
      if (!allowed && !isAdmin(req)) return fail(res, 404, 'الصورة اختفت');
      if (serveFile(req, res, path.join(UPLOAD_DIR, name), 'private, max-age=3600')) return;
      return fail(res, 404, 'الصورة اختفت');
    }

    let mm;
    if ((mm = /^\/m\/(\d+)-([A-Za-z0-9_-]{10})$/.exec(p))) return sharePage(req, res, int(mm[1]), mm[2]);

    const PAGES = { '/poster': 'poster.html', '/privacy': 'privacy.html', '/terms': 'terms.html', '/delete-account': 'delete-account.html' };
    if (PAGES[p] && serveFile(req, res, path.join(PUBLIC_DIR, PAGES[p]), 'no-cache')) return;
    if (p === '/admin' || p === '/admin/') return serveFile(req, res, path.join(PUBLIC_DIR, 'admin.html'), 'no-cache');
    if (p === '/sw.js') return serveFile(req, res, path.join(PUBLIC_DIR, 'sw.js'), 'no-cache');
    if (p === '/') {
      // first visit from a browser (or a link preview bot) gets the landing page; people already using طيف get the app
      const ck = parseCookies(req), ref = cleanRef(url.searchParams.get('ref'));
      const inApp = url.searchParams.has('app') || /HonApp/.test(req.headers['user-agent'] || '') || ck[COOKIE];
      if (!inApp && !isBot(req) && req.method === 'GET') refHit(ref, 'visit');
      // remember the source for a day, so the account made on the first request knows where it came from
      if (ref && !ck[COOKIE]) res.setHeader('Set-Cookie', cookie('ftt_ref', ref, { maxAge: 86400, secure: isHttps(req) }));
      return serveFile(req, res, path.join(PUBLIC_DIR, inApp ? 'index.html' : 'landing.html'), 'no-cache');
    }
    if (p === '/index.html' || p === '/landing.html' || p === '/404.html') return notFound(req, res);
    const file = safeJoin(PUBLIC_DIR, p);
    if (file && serveFile(req, res, file, p.endsWith('.html') ? 'no-cache' : 'public, max-age=300')) return;
    return notFound(req, res);
  } catch (e) {
    if (!res.headersSent) fail(res, e.status || 500, e.status === 413 ? 'الملف كبير' : e.status === 400 ? 'طلب غير صالح' : 'صار خطأ، جرّب مرة ثانية');
    if (!e.status) console.error(e);
  }
});

/* ---------- expiry: hide after 24h, purge the hidden copy after 30 days ---------- */
function sweep() {
  const t = now();
  for (const r of all('SELECT id, image FROM posts WHERE expires_at <= ? AND image IS NOT NULL', t)) {
    deleteImage(r.image); run('UPDATE posts SET image = NULL WHERE id = ?', r.id);
  }
  const old = t - KEEP_EXPIRED_DAYS * DAY;
  tx(() => {
    run(`DELETE FROM reports WHERE (kind='post' AND target_id IN (SELECT id FROM posts WHERE expires_at <= ?))
         OR (kind='reply' AND target_id IN (SELECT r.id FROM replies r JOIN posts p ON p.id = r.post_id WHERE p.expires_at <= ?))`, old, old);
    run('DELETE FROM posts WHERE expires_at <= ?', old);   // replies + votes cascade
  });
  for (const [k, v] of adminSessions) if (v.exp < t) adminSessions.delete(k);
  run('DELETE FROM audit_log WHERE at < ?', t - 180 * DAY);
}
sweep();
setInterval(sweep, 5 * 60_000).unref();

/* ---------- scheduled announcements go live on time ---------- */
function publishScheduled() {
  const n = run(`UPDATE posts SET status = 'live' WHERE status = 'scheduled' AND created_at <= ?`, now()).changes;
  if (n) console.log(`published ${n} scheduled announcement(s)`);
}
publishScheduled();
setInterval(publishScheduled, 60_000).unref();

/* ---------- weekly report: every Sunday morning (Palestine time) to the owner's phone and the dashboard ---------- */
function weeklyReport(force = false) {
  const local = new Date(now() + 2 * HOUR);
  const weekKey = dayKey(now() - local.getUTCDay() * DAY);   // the Sunday that starts this week
  if (!force && (local.getUTCDay() !== 0 || local.getUTCHours() < 9 || getSettings().weeklyReportKey === weekKey)) return null;
  const t = now(), w = t - 7 * DAY, w2 = t - 14 * DAY;
  const cnt = (sql, ...a) => get(sql, ...a).n;
  const r = {
    at: t, from: dayKey(w), to: dayKey(t - DAY),
    newUsers: cnt(`SELECT COUNT(*) n FROM users WHERE created_at > ? AND token_hash != 'system:hon'`, w),
    newUsersPrev: cnt(`SELECT COUNT(*) n FROM users WHERE created_at > ? AND created_at <= ? AND token_hash != 'system:hon'`, w2, w),
    posts: cnt('SELECT COUNT(*) n FROM posts WHERE created_at > ? AND official = 0', w),
    postsPrev: cnt('SELECT COUNT(*) n FROM posts WHERE created_at > ? AND created_at <= ? AND official = 0', w2, w),
    replies: cnt('SELECT COUNT(*) n FROM replies WHERE created_at > ?', w),
    activeAvg: Math.round(cnt('SELECT COUNT(*) n FROM daily_active WHERE day >= ?', dayKey(w)) / 7),
    reports: cnt('SELECT COUNT(*) n FROM reports WHERE created_at > ?', w),
    banned: cnt('SELECT COUNT(*) n FROM banned_devices WHERE created_at > ?', w),
    income: cnt('SELECT COALESCE(SUM(amount), 0) n FROM payments WHERE created_at > ?', w),
    topCat: get('SELECT cat, COUNT(*) n FROM posts WHERE created_at > ? AND official = 0 GROUP BY cat ORDER BY n DESC LIMIT 1', w)?.cat || null,
    modActions: cnt(`SELECT COUNT(*) n FROM audit_log WHERE at > ? AND who != 'المالك' AND action != 'دخل للوحة'`, w),
  };
  setSetting('weeklyReport', JSON.stringify(r)); setSetting('weeklyReportKey', weekKey);
  const pct = (a, b) => (b ? `${a >= b ? '▲' : '▼'}${Math.abs(Math.round(((a - b) / b) * 100))}٪` : '');
  const adminId = int(getSettings().adminUserId, 0);
  if (adminId) notifyUsers([adminId], { title: '📊 طيف: تقرير الأسبوع',
    body: `${r.newUsers} مستخدم جديد ${pct(r.newUsers, r.newUsersPrev)} · ${r.posts} رسالة ${pct(r.posts, r.postsPrev)} · معدل ${r.activeAvg} باليوم${r.income ? ` · دخل ${r.income} ₪` : ''}`, url: '/admin' });
  return r;
}
setInterval(() => { try { weeklyReport(); } catch (e) { console.error(e); } }, 30 * 60_000).unref();

/* ---------- watchdog: tell the owner's phone when something needs attention ---------- */
const ownerAlerted = new Map();   // key → last time (so the same problem pings at most every 6 hours)
function alertOwner(key, body) {
  const adminId = int(getSettings().adminUserId, 0);
  if (!adminId || now() - (ownerAlerted.get(key) || 0) < 6 * HOUR) return;
  ownerAlerted.set(key, now());
  notifyUsers([adminId], { title: '🛠️ طيف: تنبيه النظام', body, url: '/admin#system' });
}
function watchdog() {
  try {
    const st = fs.statfsSync(DATA_DIR), free = st.bavail * st.bsize, total = st.blocks * st.bsize;
    if (free < 1024 ** 3 || free / total < 0.08) alertOwner('disk', `المساحة على السيرفر قربت تخلص: باقي ${(free / 1024 ** 3).toFixed(1)} GB`);
  } catch {}
  const recent = recentErrors.filter((e) => now() - e.t < 15 * 60_000).length;
  if (recent >= 10) alertOwner('errors', `صار ${recent} خطأ بآخر ربع ساعة. افتح اللوحة ← النظام لتشوفها.`);
  const lb = int(getSettings().lastBackup, 0);
  if (lb && now() - lb > 30 * HOUR) alertOwner('backup', 'النسخة الاحتياطية اليومية ما انعملت من أكثر من يوم.');
  if (process.memoryUsage().rss > 220 * 1024 ** 2) alertOwner('memory', 'التطبيق عم يستهلك ذاكرة كثير. إذا ضل هيك بنعمله إعادة تشغيل.');
}
setInterval(watchdog, 10 * 60_000).unref();
// The server's cron check (deploy/update.sh) leaves a note when it had to restart طيف — report it once we're back.
setTimeout(() => {
  const note = path.join(DATA_DIR, '..', 'incident.txt');
  let text = ''; try { text = fs.readFileSync(note, 'utf8').trim(); fs.unlinkSync(note); } catch { return; }
  console.error(`انقطاع وانحل تلقائياً: ${text}`);
  alertOwner('incident', `طيف وقف شوي ورجع يشتغل لحاله ✅ (${text.slice(0, 80)})`);
}, 15_000).unref();

server.listen(PORT, process.env.HOST || '0.0.0.0', () => console.log(`طيف (Tayf) on http://localhost:${PORT}  (admin: /admin)`));
process.on('SIGTERM', () => { server.close(); db.close(); process.exit(0); });
