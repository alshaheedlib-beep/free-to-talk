import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
export const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(ROOT, 'uploads');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'freetotalk.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 4000;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  karma INTEGER NOT NULL DEFAULT 0,
  banned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

-- lat/lng are stored ROUNDED (about 100 m grid) — the exact spot is never saved.
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  cat TEXT NOT NULL,
  text TEXT NOT NULL,
  image TEXT,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  up INTEGER NOT NULL DEFAULT 0,
  down INTEGER NOT NULL DEFAULT 0,
  reports INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'live',   -- live | hidden (auto/admin) | removed
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS posts_geo ON posts(lat, lng);
CREATE INDEX IF NOT EXISTS posts_exp ON posts(expires_at);

CREATE TABLE IF NOT EXISTS replies (
  id INTEGER PRIMARY KEY,
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  reports INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'live',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS replies_post ON replies(post_id);

CREATE TABLE IF NOT EXISTS votes (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  v INTEGER NOT NULL,
  PRIMARY KEY (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,          -- post | reply
  target_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (kind, target_id, user_id)
);

-- "blocker no longer sees anything written by blocked"
CREATE TABLE IF NOT EXISTS blocks (
  blocker INTEGER NOT NULL,
  blocked INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker, blocked)
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- A ban follows the phone itself (hashed device id from the app), not just the anonymous cookie.
CREATE TABLE IF NOT EXISTS banned_devices (device_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
`);
try { db.exec('ALTER TABLE users ADD COLUMN device_hash TEXT'); } catch { /* already there */ }
// Personal recovery code (stored only as a hash) + extra logins on other phones.
try { db.exec('ALTER TABLE users ADD COLUMN code_hash TEXT'); } catch { /* already there */ }
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_code ON users(code_hash)');
db.exec(`CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
)`);
// Terms acceptance (version number), and image review for posts.
try { db.exec('ALTER TABLE users ADD COLUMN terms_version INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
try { db.exec("ALTER TABLE posts ADD COLUMN image_state TEXT NOT NULL DEFAULT 'ok'"); } catch { /* already there */ }   // ok | pending
// Shops (paid/verified accounts), official announcements, alert preferences, daily activity for stats.
try { db.exec('ALTER TABLE users ADD COLUMN ask_alerts INTEGER NOT NULL DEFAULT 1'); } catch { /* already there */ }
try { db.exec('ALTER TABLE posts ADD COLUMN official INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
try { db.exec('ALTER TABLE posts ADD COLUMN reach_km REAL NOT NULL DEFAULT 0'); } catch { /* already there */ }
try { db.exec('ALTER TABLE posts ADD COLUMN biz_id INTEGER'); } catch { /* already there */ }
db.exec(`CREATE TABLE IF NOT EXISTS businesses (
  id INTEGER PRIMARY KEY,
  user_id INTEGER UNIQUE NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  whatsapp TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  max_hours INTEGER NOT NULL DEFAULT 72,
  plan_until INTEGER NOT NULL,
  created_at INTEGER NOT NULL
)`);
db.exec(`CREATE TABLE IF NOT EXISTS daily_active (day TEXT NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (day, user_id))`);
db.exec(`CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY, biz_id INTEGER, amount REAL NOT NULL, what TEXT NOT NULL, created_at INTEGER NOT NULL
)`);
// Locked messages: readable only by people who physically reach the spot (then stay open for them).
try { db.exec('ALTER TABLE posts ADD COLUMN locked INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
db.exec(`CREATE TABLE IF NOT EXISTS unlocks (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (post_id, user_id)
)`);
db.exec('CREATE INDEX IF NOT EXISTS users_device ON users(device_hash)');

// where people came from (poster, shared message, QR on the website…) — counts only, per day
try { db.exec('ALTER TABLE users ADD COLUMN ref TEXT'); } catch { /* already there */ }
db.exec(`CREATE TABLE IF NOT EXISTS ref_hits (day TEXT NOT NULL, ref TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, ref, kind))`);
// quick polls: the options live on the post as JSON, one vote per person
try { db.exec('ALTER TABLE posts ADD COLUMN poll TEXT'); } catch { /* already there */ }
db.exec(`CREATE TABLE IF NOT EXISTS poll_votes (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL, choice INTEGER NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (post_id, user_id)
)`);
// emoji reactions: one per person per message
db.exec(`CREATE TABLE IF NOT EXISTS reactions (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL, emoji TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (post_id, user_id)
)`);
// saved messages (they still disappear when their time ends)
db.exec(`CREATE TABLE IF NOT EXISTS saved (
  user_id INTEGER NOT NULL, post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, post_id)
)`);
// helper moderators: they can only handle reports and photos; every action is logged
db.exec(`CREATE TABLE IF NOT EXISTS moderators (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, last_login INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, action TEXT NOT NULL, target TEXT)`);
db.exec('CREATE INDEX IF NOT EXISTS audit_at ON audit_log(at)');

export const get = (sql, ...p) => db.prepare(sql).get(...p);
export const all = (sql, ...p) => db.prepare(sql).all(...p);
export const run = (sql, ...p) => db.prepare(sql).run(...p);
export function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

const DEFAULTS = {
  // Test spots let you try the app without real GPS (needed while the site is on plain http).
  testMode: '1',
  postTtlHours: '24',
  reportsToHide: '3',
  downvotesToHide: '5',
  postsPerHour: '5',
  repliesPerHour: '30',
  // Words that block a post/reply. Edit freely from /admin (one per line).
  bannedWords: '',
  // Photos: 'new' = photos from new accounts wait for your approval, 'all' = every photo waits, 'off' = no review.
  imageReview: 'new',
};
for (const [k, v] of Object.entries(DEFAULTS)) run('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)', k, v);
// A starter list of common insults (dialect + MSA). Added once if the list is empty; edit it any time from the dashboard.
// (words with everyday meanings — like a lost dog, garbage on the street or a thief at the parking — are left out on purpose)
const STARTER_WORDS = ['واطي', 'حقير', 'تافه', 'غبي', 'اهبل', 'هبيلة', 'خنزير', 'منيك', 'شرموط', 'شرموطة', 'قحبة', 'عرص', 'منيوك', 'كس', 'كسمك', 'كس امك', 'طيز', 'زب', 'نيك', 'يلعن', 'يلعن ابوك', 'يلعن دينك', 'ابن الكلب', 'ابن الحرام', 'يا حمار', 'يا حيوان', 'يا كلب', 'سافل', 'سافلة', 'ساقط', 'ساقطة', 'لوطي', 'خول', 'ديوث', 'معرص', 'fuck', 'shit', 'bitch', 'asshole'];
if (!String(get("SELECT value FROM settings WHERE key = 'bannedWords'")?.value || '').trim()) {
  run("UPDATE settings SET value = ? WHERE key = 'bannedWords'", STARTER_WORDS.join('\n'));
}
// the account that writes official announcements ("طيف")
run(`INSERT OR IGNORE INTO users(token_hash, created_at, last_seen, karma, terms_version) VALUES ('system:hon', 0, 0, 0, 999)`);
export const SYSTEM_ID = get(`SELECT id FROM users WHERE token_hash = 'system:hon'`).id;

export function getSettings() {
  const s = {};
  for (const r of all('SELECT key, value FROM settings')) s[r.key] = r.value;
  return s;
}
export function setSetting(key, value) {
  run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
}
