import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, UPLOAD_DIR, DATA_DIR, db, get, all, run, tx, getSettings, setSetting } from './lib/db.mjs';
import {
  now, int, num, sha256, randomToken, MIME, SEC_HEADERS, roundCoord, distanceM, boundingBox, validCoords, approxDistance,
  findBannedWord, cleanText, rateLimit, sendJson, parseCookies, cookie, readJson, clientIp,
} from './lib/util.mjs';
import { registerToken, notifyReply, pushEnabled } from './lib/push.mjs';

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

/* ---------- pulse: how many people opened هون around here lately ---------- */
// Kept only in memory, on the ~100 m grid, for 15 minutes — never stored, never shown per person.
const presence = new Map();   // user id → { lat, lng, t }
function pulse(me, lat, lng, km) {
  const t = now();
  presence.set(me.id, { lat: roundCoord(lat), lng: roundCoord(lng), t });
  let n = 0;
  for (const v of presence.values()) if (t - v.t < PULSE_WINDOW && distanceM(lat, lng, v.lat, v.lng) <= km * 1000) n++;
  return n >= PULSE_MIN ? n : 0;
}
setInterval(() => { const t = now(); for (const [k, v] of presence) if (t - v.t > PULSE_WINDOW) presence.delete(k); }, 5 * 60_000).unref();

const TTL_STEPS = [1, 3, 6, 12, 24, 48, 72];
function ttlChoices(S) {
  const max = Math.min(72, Math.max(1, int(S.postTtlHours, 24)));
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
    const r = run('INSERT INTO users(token_hash, created_at, last_seen) VALUES (?, ?, ?)', sha256(fresh), t, t);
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
const adminSessions = new Map();   // token → expiry
function isAdmin(req) {
  const tok = parseCookies(req).ftt_admin;
  const exp = tok && adminSessions.get(tok);
  return !!exp && exp > now();
}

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
    distText: dist == null ? '' : approxDistance(dist),
  };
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
      push: pushEnabled(),
      ttlHours: int(S.postTtlHours, 24), ttlChoices: ttlChoices(S), maxPost: MAX_POST, maxReply: MAX_REPLY,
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
        AND p.user_id NOT IN (SELECT blocked FROM blocks WHERE blocker = ?)
        ${cat === 'locked' ? 'AND p.locked = 1' : cat && CATEGORIES[cat] ? 'AND p.cat = ?' : ''}
      ORDER BY p.created_at DESC LIMIT 300`,
      me.id, me.id, me.id, now(), b.minLat, b.maxLat, b.minLng, b.maxLng, me.id, ...(cat && CATEGORIES[cat] ? [cat] : []));
    let posts = rows.map((r) => postView(r, me, lat, lng, tryUnlock(r, me, lat, lng))).filter((x) => x.dist <= km * 1000 + 100);
    if (sort === 'near') posts.sort((a, b2) => a.dist - b2.dist);
    else if (sort === 'top') posts.sort((a, b2) => (b2.score + b2.replies) - (a.score + a.replies));
    posts = posts.slice(0, 150);
    // a gentle "is anyone around?" hint without revealing anyone's position
    const wider = posts.length ? 0 : (() => {
      const w = boundingBox(lat, lng, 10);
      return get(`SELECT COUNT(*) AS n FROM posts WHERE status='live' AND expires_at > ? AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`,
        now(), w.minLat, w.maxLat, w.minLng, w.maxLng).n;
    })();
    return sendJson(res, 200, { posts, radiusKm: km, widerCount: wider, pulse: pulse(me, lat, lng, km) });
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
    let image = null;
    if (body.image) {
      const r = saveImage(body.image);
      if (r.error) return fail(res, 400, r.error);
      image = r.name;
    }
    const t = now();
    // The writer picks how long the message stays (1h … the admin's maximum, 24h by default).
    const choices = ttlChoices(S);
    const ttl = (choices.includes(int(body.ttlHours)) ? int(body.ttlHours) : choices[choices.length - 1]) * HOUR;
    const mode = S.imageReview || 'new';
    const trusted = t - me.created_at >= TRUSTED_AGE && me.karma >= TRUSTED_KARMA;
    const imageState = !image || mode === 'off' || (mode === 'new' && trusted) ? 'ok' : 'pending';
    const r = run(`INSERT INTO posts(user_id, cat, text, image, lat, lng, created_at, expires_at, locked, image_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      me.id, cat, text, image, roundCoord(lat), roundCoord(lng), t, t + ttl, body.locked ? 1 : 0, imageState);
    const row = get('SELECT * FROM posts WHERE id = ?', Number(r.lastInsertRowid));
    return sendJson(res, 201, { post: postView(row, me, lat, lng) });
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

    if (method === 'DELETE' && !action) {
      if (post.user_id !== me.id) return fail(res, 403, 'مش رسالتك');
      run(`UPDATE posts SET status = 'removed' WHERE id = ?`, id);
      deleteImage(post.image); run('UPDATE posts SET image = NULL WHERE id = ?', id);
      recomputeKarma(me.id);
      return sendJson(res, 200, { ok: true });
    }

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
    const n = get(`SELECT reports FROM ${table} WHERE id = ?`, id).reports;
    // "تهديد أو خطر" hides at once; anything else after N different people report it.
    if (why === 'danger' || n >= int(S.reportsToHide, 3)) run(`UPDATE ${table} SET status = 'hidden' WHERE id = ? AND status = 'live'`, id);
  }
  return sendJson(res, 200, { ok: true });
}

/* ---------- admin password: the one set from the dashboard wins over the install-time one ---------- */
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
    if (!checkAdminPassword(String(body.password || ''))) return fail(res, 401, 'كلمة السر غلط');
    const tok = randomToken();
    adminSessions.set(tok, now() + 7 * DAY);
    res.setHeader('Set-Cookie', `ftt_admin=${tok}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${7 * 86400}${isHttps(req) ? '; Secure' : ''}`);
    return sendJson(res, 200, { ok: true });
  }
  if (!isAdmin(req)) return fail(res, 401, 'سجّل دخول');
  let m0;

  if (method === 'GET' && p === '/api/admin/overview') {
    const t = now();
    const stats = {
      livePosts: get(`SELECT COUNT(*) n FROM posts WHERE status='live' AND expires_at > ?`, t).n,
      postsToday: get(`SELECT COUNT(*) n FROM posts WHERE created_at > ?`, t - DAY).n,
      repliesToday: get(`SELECT COUNT(*) n FROM replies WHERE created_at > ?`, t - DAY).n,
      activeUsers: get(`SELECT COUNT(*) n FROM users WHERE last_seen > ?`, t - DAY).n,
      users: get(`SELECT COUNT(*) n FROM users`).n,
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
    const settings = { ...getSettings() }; delete settings.adminPassHash;
    return sendJson(res, 200, { stats, queue, images, recent, settings, reasons: REASONS, categories: CATEGORIES });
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
    for (const k of [...adminSessions.keys()]) if (k !== mine) adminSessions.delete(k);   // log out every other device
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

    if (p === '/healthz') return sendJson(res, 200, { ok: true });
    // Short link for testers: always the newest Android build from GitHub.
    if (p === '/android' || p === '/android/') {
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

    const PAGES = { '/privacy': 'privacy.html', '/terms': 'terms.html', '/delete-account': 'delete-account.html' };
    if (PAGES[p] && serveFile(req, res, path.join(PUBLIC_DIR, PAGES[p]), 'no-cache')) return;
    if (p === '/admin' || p === '/admin/') return serveFile(req, res, path.join(PUBLIC_DIR, 'admin.html'), 'no-cache');
    if (p === '/sw.js') return serveFile(req, res, path.join(PUBLIC_DIR, 'sw.js'), 'no-cache');
    const file = p === '/' ? path.join(PUBLIC_DIR, 'index.html') : safeJoin(PUBLIC_DIR, p);
    if (file && serveFile(req, res, file, p === '/' || p.endsWith('.html') ? 'no-cache' : 'public, max-age=300')) return;
    // the app is a single page — unknown paths open it
    return serveFile(req, res, path.join(PUBLIC_DIR, 'index.html'), 'no-cache');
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
  for (const [k, exp] of adminSessions) if (exp < t) adminSessions.delete(k);
}
sweep();
setInterval(sweep, 5 * 60_000).unref();

server.listen(PORT, process.env.HOST || '0.0.0.0', () => console.log(`هون (Hon) on http://localhost:${PORT}  (admin: /admin)`));
process.on('SIGTERM', () => { server.close(); db.close(); process.exit(0); });
