const crypto = require('node:crypto');

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('hex');

function hashPassword(pw, salt = rand(16)) {
  return { salt, hash: crypto.scryptSync(String(pw), salt, 32).toString('hex') };
}
function checkPassword(pw, salt, hash) {
  const a = crypto.scryptSync(String(pw || ''), salt, 32), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const DUMMY = hashPassword('not-a-real-password'); // burns the same time for unknown accounts

// Sessions and one-time tokens live in SQLite, so they survive restarts. Only hashes are stored.
function makeTokens(db, now = () => Date.now()) {
  const DAY = 86400000;
  return {
    create(kind, subjectId, ttl = 30 * DAY) {
      const token = rand(32);
      db.prepare('INSERT INTO sessions (token_hash,kind,subject_id,expires) VALUES (?,?,?,?)').run(sha(token), kind, subjectId, now() + ttl);
      return token;
    },
    get(token, kind) {
      if (!token) return null;
      const r = db.prepare('SELECT kind,subject_id,expires FROM sessions WHERE token_hash=?').get(sha(token));
      return r && r.kind === kind && r.expires > now() ? r.subject_id : null;
    },
    destroy(token) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(token)); },
    destroyAll(kind, subjectId) { db.prepare('DELETE FROM sessions WHERE kind=? AND subject_id=?').run(kind, subjectId); },
    purge() { db.prepare('DELETE FROM sessions WHERE expires<=?').run(now()); },
  };
}

// Sliding-window limiter: allow(key, max, windowMs) -> true if the request may proceed.
function makeLimiter(now = () => Date.now()) {
  const hits = new Map();
  const allow = (key, max, windowMs) => {
    const t = now(), arr = (hits.get(key) || []).filter(x => x > t - windowMs);
    if (arr.length >= max) { hits.set(key, arr); return false; }
    arr.push(t); hits.set(key, arr); return true;
  };
  allow.sweep = () => { const t = now(); for (const [k, v] of hits) if (!v.length || v[v.length - 1] < t - 3600000) hits.delete(k); };
  return allow;
}

module.exports = { sha, rand, hashPassword, checkPassword, DUMMY, makeTokens, makeLimiter };
